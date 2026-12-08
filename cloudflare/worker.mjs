import { bangkokWorkDate } from '../payroll-window.mjs';
import { defaultOfficeShift } from '../office-schedule.mjs';

function response(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function databaseIsReady(env) {
  if (!['staging', 'production'].includes(env.HR_ENVIRONMENT) || !env.HR_DB) return false;
  const row = await env.HR_DB
    .prepare('SELECT name FROM database_environment WHERE id = 1')
    .first();
  return row?.name === env.HR_ENVIRONMENT;
}

async function readMyEmployee(request, env, operation) {
  const token = /^Bearer ([^\s,]{1,8192})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) return response({ error: 'line_login_required' }, 401);
  const channelId = String(env.LINE_LOGIN_CHANNEL_ID ?? '').trim();
  if (!/^\d+$/.test(channelId) || !await databaseIsReady(env)) {
    return response({ error: 'line_configuration_unavailable' }, 503);
  }

  const verified = await globalThis.fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: token, client_id: channelId }).toString(),
  }).catch(error => {
    console.warn('LINE verification network failure', { type: error?.name });
    return null;
  });
  if (!verified) return response({ error: 'line_verification_unavailable' }, 503);
  if (verified.status === 400 || verified.status === 401) {
    return response({ error: 'line_login_required' }, 401);
  }
  if (!verified.ok) {
    console.warn('LINE verification unavailable', { status: verified.status });
    return response({ error: 'line_verification_unavailable' }, 503);
  }

  const identity = await verified.json();
  if (typeof identity.sub !== 'string' || !identity.sub ||
      identity.aud !== channelId || identity.iss !== 'https://access.line.me' ||
      !Number.isFinite(identity.exp) || identity.exp <= Date.now() / 1000) {
    return response({ error: 'line_login_required' }, 401);
  }

  if (operation === 'pair') {
    const length = Number(request.headers.get('Content-Length'));
    if (length > 256) return response({ error: 'invalid_invite' }, 400);
    const raw = await request.text();
    const code = raw.trim();
    if (raw.length > 256 || !/^[a-f0-9]{32}$/.test(code)) return response({ error: 'invalid_invite' }, 400);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
    const codeHash = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    const applied = await env.HR_DB.prepare(
      'UPDATE staging_employee_invites SET claimed_line_user_id = ? WHERE code_hash = ? AND claimed_line_user_id IS NULL AND expires_at > ? AND NOT EXISTS (SELECT 1 FROM employees WHERE line_user_id = ?)'
    ).bind(identity.sub, codeHash, Math.floor(Date.now() / 1000), identity.sub).run();
    if (applied.meta.changes !== 1) return response({ error: 'invalid_or_used_invite' }, 409);
  }

  const employee = await env.HR_DB.prepare(
    'SELECT employee_code, payroll_group, role, home_branch_id FROM employees WHERE line_user_id = ? AND active = 1'
  ).bind(identity.sub).first();
  if (operation === 'registration' || operation === 'registration-options') {
    if (employee) return response({ error: 'already_employee' }, 409);
    return applicationRequest(request, env.HR_DB, identity.sub, operation);
  }
  if (!employee) return response({ error: 'employee_access_required' }, 403);
  if (operation === 'application-list' || operation === 'application-decision') {
    return reviewApplications(request, env, employee, operation);
  }
  if (operation === 'attendance') return recordTestAttendance(request, env.HR_DB, employee);
  if (operation === 'checkout-request') return requestCheckout(request, env.HR_DB, employee);
  if (operation === 'review-list' || operation === 'review-checkout') {
    return reviewCheckout(request, env, employee, operation === 'review-list');
  }
  if (env.HR_ENVIRONMENT === 'staging' && employee.employee_code.startsWith('TEST-')) {
    const latest = await env.HR_DB.prepare(
      'SELECT action, recorded_at FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1'
    ).bind(employee.employee_code).first();
    const openCheckIn = latest?.action === 'CHECK_IN' ? latest.recorded_at : null;
    const workDate = bangkokWorkDate(new Date());
    let officeSchedule = null;
    if (employee.payroll_group === 'office') {
      try {
        const shift = defaultOfficeShift(workDate);
        officeSchedule = shift ? { kind: 'standard', ...shift } : { kind: 'no_default_shift' };
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        officeSchedule = { kind: 'calendar_unavailable' };
      }
    }
    return response({ employee, openCheckIn, latestAttendance: latest ?? null, officeSchedule });
  }
  return response({ employee });
}

async function applicationRequest(request, db, subject, operation) {
  const existing = await db.prepare('SELECT application_id, status FROM employee_applications WHERE line_user_id = ?')
    .bind(subject).first();
  if (existing) return response({ application: existing });
  if (operation === 'registration-options') {
    const { results } = await db.prepare(
      'SELECT option_id, label FROM registration_options WHERE active = 1 ORDER BY display_order, option_id'
    ).all();
    return response({ options: results });
  }
  const reader = request.body?.getReader();
  if (!reader) return response({ error: 'invalid_application' }, 400);
  let length = 0;
  let body = '';
  const decoder = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 1020000) {
      await reader.cancel();
      return response({ error: 'document_too_large' }, 413);
    }
    body += decoder.decode(value, { stream: true });
  }
  let data;
  try { data = JSON.parse(body + decoder.decode()); }
  catch { return response({ error: 'invalid_application' }, 400); }
  const clean = (value) => typeof value === 'string' ? value.trim() : '';
  const firstName = clean(data?.firstName);
  const lastName = clean(data?.lastName);
  const nickname = clean(data?.nickname);
  const birthDate = clean(data?.birthDate);
  const gender = clean(data?.gender);
  const option = clean(data?.option);
  if (![firstName, lastName, nickname].every(value => value && value.length <= 100) ||
      (gender && !['man', 'woman', 'another'].includes(gender)) ||
      !['id_card', 'passport'].includes(data?.documentType) || !option || option.length > 100) {
    return response({ error: 'invalid_application' }, 400);
  }
  const birth = new Date(birthDate + 'T00:00:00Z');
  if (birthDate && (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || !Number.isFinite(birth.getTime()) ||
      birth.toISOString().slice(0, 10) !== birthDate || birthDate > bangkokWorkDate(new Date()))) {
    return response({ error: 'invalid_birth_date' }, 400);
  }
  const base64 = data.documentBase64;
  if (typeof base64 !== 'string' || base64.length > 1000000) return response({ error: 'document_too_large' }, 413);
  let decoded;
  try { decoded = atob(base64); } catch { return response({ error: 'invalid_document' }, 400); }
  const bytes = Uint8Array.from(decoded, value => value.charCodeAt(0));
  const mime = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
    : decoded.startsWith(String.fromCharCode(137) + 'PNG' + String.fromCharCode(13,10,26,10)) ? 'image/png'
    : decoded.startsWith('%PDF-') ? 'application/pdf' : null;
  if (!mime) return response({ error: 'invalid_document' }, 400);

  await db.prepare(
    "INSERT INTO employee_applications (application_id,line_user_id,first_name,last_name,nickname,birth_date,birthday_greeting,gender,option_id,document_type,document_mime,document_bytes,submitted_at) " +
    "SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM registration_options WHERE option_id = ? AND active = 1) " +
    "AND NOT EXISTS (SELECT 1 FROM employees WHERE line_user_id = ? AND active = 1) ON CONFLICT(line_user_id) DO NOTHING"
  ).bind(crypto.randomUUID(), subject, firstName, lastName, nickname, birthDate || null,
    birthDate && data.birthdayGreeting === true ? 1 : 0, gender || null, option, data.documentType, mime,
    bytes.buffer, new Date().toISOString(), option, subject).run();
  const saved = await db.prepare('SELECT application_id, status FROM employee_applications WHERE line_user_id = ?')
    .bind(subject).first();
  return saved ? response({ application: saved }) : response({ error: 'invalid_branch_option' }, 409);
}

async function reviewApplications(request, env, reviewer, operation) {
  const owner = reviewer.role === 'OWNER';
  const manager = reviewer.role === 'MANAGER' &&
    String(env.HR_RETAIL_MANAGER_CODES ?? '').split(',').map(code => code.trim()).includes(reviewer.employee_code);
  if (!reviewer.employee_code.startsWith('TEST-') || (!owner && !manager)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const db = env.HR_DB;
  const scope = "o.branch_id GLOB 'TEST-*' AND (? = 1 OR o.branch_id <> 'TEST-OFFICE')";
  if (operation === 'application-list') {
    const { results } = await db.prepare(
      "SELECT a.application_id, a.first_name, a.last_name, a.nickname, o.label, a.document_type " +
      "FROM employee_applications a JOIN registration_options o ON o.option_id = a.option_id " +
      "WHERE a.status = 'PENDING' AND o.active = 1 AND " + scope + " ORDER BY a.submitted_at LIMIT 100"
    ).bind(owner ? 1 : 0).all();
    return response({ applications: results });
  }
  const data = await request.json().catch(() => null);
  if (typeof data?.id !== 'string' || !['APPROVED', 'REJECTED'].includes(data.decision)) {
    return response({ error: 'invalid_review' }, 400);
  }
  const result = await db.prepare(
    "UPDATE employee_applications SET status = ?, reviewed_by = ?, reviewed_at = ? " +
    "WHERE application_id = ? AND status = 'PENDING' " +
    "AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.line_user_id = employee_applications.line_user_id) " +
    "AND EXISTS (SELECT 1 FROM registration_options o WHERE o.option_id = employee_applications.option_id AND o.active = 1 AND " + scope + ")"
  ).bind(data.decision, reviewer.employee_code, new Date().toISOString(), data.id, owner ? 1 : 0).run();
  return result.meta.changes === 1 ? response({ decision: data.decision }) : response({ error: 'review_conflict' }, 409);
}

async function requestCheckout(request, db, employee) {
  if (employee.role !== 'STAFF' || !employee.employee_code.startsWith('TEST-')) {
    return response({ error: 'test_employee_required' }, 403);
  }
  const input = await request.json().catch(() => null);
  const time = input?.checkoutTime;
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
  if (typeof time !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time) || !reason || reason.length > 500) {
    return response({ error: 'invalid_checkout_request' }, 400);
  }
  const end = Date.parse(time + ':00+07:00');
  if (!Number.isFinite(end) || new Date(end + 7 * 3600000).toISOString().slice(0, 16) !== time || end > Date.now()) {
    return response({ error: 'invalid_checkout_request' }, 400);
  }
  const latest = await db.prepare(
    'SELECT event_id, action, recorded_at FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1'
  ).bind(employee.employee_code).first();
  if (latest?.action !== 'CHECK_IN' || end <= Date.parse(latest.recorded_at)) {
    return response({ error: 'shift_not_open_or_time_invalid' }, 409);
  }
  const checkedOut = new Date(end).toISOString();
  await db.prepare(
    "INSERT INTO checkout_requests (check_in_id, employee_code, requested_checkout_at, reason, requested_at) SELECT ?, ?, ?, ?, ? " +
    "WHERE ? = (SELECT event_id FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1) " +
    "ON CONFLICT (check_in_id) DO NOTHING"
  ).bind(latest.event_id, employee.employee_code, checkedOut, reason, new Date().toISOString(),
    latest.event_id, employee.employee_code).run();
  const saved = await db.prepare('SELECT decision FROM checkout_requests WHERE check_in_id = ?')
    .bind(latest.event_id).first();
  return saved ? response({ decision: saved.decision }) : response({ error: 'shift_not_open_or_time_invalid' }, 409);
}

async function reviewCheckout(request, env, viewer, list) {
  const owner = viewer.role === 'OWNER';
  const retailManager = viewer.role === 'MANAGER' &&
    String(env.HR_RETAIL_MANAGER_CODES ?? '').split(',').map(code => code.trim()).includes(viewer.employee_code);
  if (!viewer.employee_code.startsWith('TEST-') || (!owner && !retailManager)) {
    return response({ error: 'review_access_required' }, 403);
  }
  const db = env.HR_DB;
  if (list) {
    const { results } = await db.prepare(
      "SELECT r.check_in_id, r.employee_code, r.requested_checkout_at, r.reason, r.decision " +
      "FROM checkout_requests r JOIN employees e ON e.employee_code = r.employee_code " +
      "WHERE (? = 1 OR e.payroll_group = 'retail') ORDER BY r.requested_at DESC LIMIT 100"
    ).bind(owner ? 1 : 0).all();
    return response({ requests: results });
  }
  const data = await request.json().catch(() => null);
  if (typeof data?.id !== 'string' || !['APPROVED', 'REJECTED'].includes(data.decision)) {
    return response({ error: 'invalid_review' }, 400);
  }
  const result = await db.prepare(
    "UPDATE checkout_requests SET decision = ?, reviewed_by = ?, reviewed_at = ? WHERE check_in_id = ? AND decision = 'PENDING' " +
    "AND EXISTS (SELECT 1 FROM employees e WHERE e.employee_code = checkout_requests.employee_code AND (? = 1 OR e.payroll_group = 'retail')) " +
    "AND (? = 'REJECTED' OR check_in_id = (SELECT event_id FROM attendance_events WHERE employee_code = checkout_requests.employee_code " +
    "ORDER BY recorded_at DESC, rowid DESC LIMIT 1))"
  ).bind(data.decision, viewer.employee_code, new Date().toISOString(), data.id, owner ? 1 : 0, data.decision).run();
  return result.meta.changes === 1 ? response({ decision: data.decision }) : response({ error: 'review_conflict' }, 409);
}

async function recordTestAttendance(request, db, employee) {
  if (employee.role !== 'STAFF' || !employee.employee_code.startsWith('TEST-') ||
      !employee.home_branch_id.startsWith('TEST-')) {
    return response({ error: 'test_employee_required' }, 403);
  }

  const reader = request.body?.getReader();
  let body = '';
  if (!reader) return response({ error: 'invalid_attendance_request' }, 400);
  const decoder = new TextDecoder();
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 205000) {
      await reader.cancel();
      return response({ error: 'selfie_too_large' }, 413);
    }
    body += decoder.decode(value, { stream: true });
  }
  let data;
  try { data = JSON.parse(body + decoder.decode()); }
  catch { return response({ error: 'invalid_attendance_request' }, 400); }
  const { action, key, latitude, longitude, accuracy, selfie } = data ?? {};
  if (!['CHECK_IN', 'CHECK_OUT'].includes(action) || typeof key !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(key)) {
    return response({ error: 'invalid_attendance_request' }, 400);
  }

  const previous = await db.prepare(
    'SELECT event_id, action, work_date, recorded_at FROM attendance_events WHERE employee_code = ? AND idempotency_key = ?'
  ).bind(employee.employee_code, key).first();
  if (previous) return previous.action === action
    ? response({ event: previous }) : response({ error: 'attendance_conflict' }, 409);

  if (![latitude, longitude, accuracy].every(Number.isFinite) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || accuracy < 0 || accuracy > 100) {
    return response({ error: 'gps_accuracy_required' }, 422);
  }
  if (typeof selfie !== 'string' || selfie.length > 200000 || selfie.length % 4 !== 0 ||
      !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(selfie)) {
    return response({ error: 'selfie_required' }, 422);
  }
  const jpeg = atob(selfie);
  if (!jpeg.endsWith(String.fromCharCode(255, 217))) return response({ error: 'selfie_required' }, 422);
  const branch = await db.prepare('SELECT latitude, longitude, radius_m FROM branches WHERE branch_id = ?')
    .bind(employee.home_branch_id).first();
  if (!branch || ![branch.latitude, branch.longitude, branch.radius_m].every(Number.isFinite) || branch.radius_m <= 0) {
    return response({ error: 'branch_gps_unavailable' }, 503);
  }
  const radians = Math.PI / 180;
  const a = Math.sin((latitude - branch.latitude) * radians / 2) ** 2 +
    Math.cos(latitude * radians) * Math.cos(branch.latitude * radians) *
    Math.sin((longitude - branch.longitude) * radians / 2) ** 2;
  if (12742000 * Math.asin(Math.sqrt(Math.min(1, a))) > branch.radius_m) {
    return response({ error: 'outside_branch' }, 422);
  }
  const now = new Date();
  const today = bangkokWorkDate(now);
  const latest = await db.prepare(
    'SELECT event_id, action, work_date, recorded_at FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1'
  ).bind(employee.employee_code).first();
  if (action === 'CHECK_IN' && latest?.action === 'CHECK_IN') {
    return response({ error: 'attendance_conflict', event: latest }, 409);
  }
  const workDate = action === 'CHECK_OUT' && latest?.action === 'CHECK_IN' ? latest.work_date : today;
  if (action === 'CHECK_OUT' && latest?.action === 'CHECK_IN') {
    const elapsed = Math.floor((now.getTime() - Date.parse(latest.recorded_at)) / 60000);
    if (elapsed < 540 && data.confirmedCheckIn !== latest.event_id) {
      return response({ error: 'confirm_early_checkout', remaining_minutes: 540 - elapsed, check_in_id: latest.event_id }, 409);
    }
  }

  await db.prepare(
    "INSERT INTO attendance_events (event_id, employee_code, idempotency_key, action, work_date, recorded_at, branch_id, latitude, longitude, accuracy_m, selfie_jpeg_base64) " +
    "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE COALESCE((SELECT action FROM attendance_events WHERE employee_code = ? " +
    "AND work_date = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1), '') = ? " +
    "AND (? = 'CHECK_IN' OR (SELECT event_id FROM attendance_events WHERE employee_code = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1) = ?) " +
    "ON CONFLICT (employee_code, idempotency_key) DO NOTHING"
  ).bind(crypto.randomUUID(), employee.employee_code, key, action, workDate, now.toISOString(),
    employee.home_branch_id, latitude, longitude, accuracy, selfie, employee.employee_code, workDate, action === 'CHECK_IN' ? '' : 'CHECK_IN',
    action, employee.employee_code, latest?.event_id ?? '').run();

  const event = await db.prepare(
    'SELECT event_id, action, work_date, recorded_at FROM attendance_events WHERE employee_code = ? AND idempotency_key = ?'
  ).bind(employee.employee_code, key).first();
  if (!event || event.action !== action) {
    const alreadyRecorded = await db.prepare(
      'SELECT action, work_date, recorded_at FROM attendance_events WHERE employee_code = ? AND work_date = ? AND action = ? ORDER BY recorded_at DESC LIMIT 1'
    ).bind(employee.employee_code, workDate, action).first();
    return response({ error: 'attendance_conflict', event: alreadyRecorded ?? null }, 409);
  }
  return response({ event });
}

function liffPage(env) {
  if (env.HR_ENVIRONMENT !== 'staging' || !/^\d+-[A-Za-z0-9]+$/.test(env.HR_LIFF_ID ?? '')) {
    return new Response(null, { status: 404 });
  }
  return new Response(`<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HR for All | ระบบทดสอบ</title>
<style>
  :root { color-scheme: light; font: 16px/1.6 system-ui, "Leelawadee UI", sans-serif; color: #223d2b; background: #fff8eb; }
  * { box-sizing: border-box; }
  body { margin: 0; background: linear-gradient(150deg, #eef6e6 0%, #fff8eb 70%); min-height: 100vh; }
  main { max-width: 520px; margin: auto; padding: 24px 16px 40px; }
  .brand { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
  .brand strong { font-size: 1.125rem; }
  .brand select { font: inherit; font-size: .875rem; background: #fff; border: 1px solid #9caf99; border-radius: 10px; padding: 7px; }
  .brand span { color: #516450; font-size: .875rem; }
  .hero { padding: 22px; border-radius: 24px; background: #dfedc8; border: 1px solid #cddeb6; }
  h1, h2, p { margin: 0; }
  h1 { font-size: clamp(1.6rem, 7vw, 2rem); line-height: 1.35; }
  h2 { font-size: 1.25rem; }
  .hero p { margin-top: 8px; }
  .card { background: #fff; border: 1px solid #dce6d5; border-radius: 22px; padding: 18px; margin-top: 14px; box-shadow: 0 8px 24px #273d2410; }
  .hint { color: #516450; margin: 4px 0 14px; }
  button, input { min-height: 48px; font: inherit; border-radius: 14px; }
  button { width: 100%; border: 1px solid transparent; padding: 10px 14px; background: #2c623b; color: white; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: .65; cursor: wait; }
  :focus-visible { outline: 3px solid #235d4b; outline-offset: 3px; }
  .actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(125px, 100%), 1fr)); gap: 10px; }
  .checkout { background: #ffe0a7; color: #55351d; border-color: #f3ce90; }
  #capture { width: min(100% - 24px, 460px); border: 0; border-radius: 20px; padding: 18px; }
  #capture::backdrop { background: #15281bc0; }
  #selfie-preview { display: block; width: 100%; aspect-ratio: 4 / 3; object-fit: contain; background: #14231a; border-radius: 14px; transform: scaleX(-1); margin: 10px 0; }
  #renew-session { margin-top: 10px; }
  #status:not(:empty) { margin-top: 12px; padding: 12px 14px; border-radius: 14px; background: #eef6e8; overflow-wrap: anywhere; }
  #registration label { display: block; margin: 12px 0; }
  #registration input:not([type="checkbox"]), #registration select { display: block; min-height: 44px; width: 100%; padding: 8px; border: 1px solid #9caf99; border-radius: 10px; font: inherit; }
  #registration input[type="checkbox"] { min-height: auto; }
  #pair input { display: block; width: 100%; margin: 6px 0 10px; border: 1px solid #9caf99; padding: 8px 10px; }
</style>
</head>
<body>
<main>
  <div class="brand">
    <strong>HR for All</strong>
    <span>ระบบทดสอบ</span>
    <select id="welcome-language" aria-label="Language / ภาษา">
      <option value="th" lang="th">ไทย</option>
      <option value="lo" lang="lo">ລາວ</option>
      <option value="my" lang="my">မြန်မာ</option>
    </select>
  </div>
  <header class="hero">
    <h1 id="greeting">สวัสดีทีมของเรา ☀️</h1>
    <p id="welcome-note">ขอให้วันนี้เป็นวันที่ดีนะ ค่อย ๆ ทำทีละอย่าง เราเป็นกำลังใจให้ 🌿</p>
  </header>
  <section class="card" aria-label="บัญชีและสถานะ">
    <button id="sign-in" type="button">ตรวจบัญชี LINE</button>
    <p id="status" role="status"></p>
    <button id="renew-session" type="button" hidden>เข้าสู่ระบบ LINE ใหม่</button>
  </section>
  <section class="card" id="test-attendance" hidden>
    <h2>ลงเวลาจำลอง</h2>
    <p class="hint">รายการจะบันทึกในฐานทดสอบ</p>
    <div class="hint" id="office-workday" hidden></div>
    <p class="hint" id="latest-attendance" hidden></p>
    <div id="checkout-reminder" hidden>
      <p>เช็กอินมาอย่างน้อย 11 ชั่วโมงแล้ว ยังทำงานอยู่หรือลืมเช็กเอาต์?</p>
      <button class="checkout" id="still-working" type="button">ยังทำงานอยู่</button>
      <p class="hint">ถ้าออกจากสาขาแล้ว ให้แจ้งหัวหน้าพร้อมเวลาออกจริง</p>
    </div>
    <form id="manual-checkout">
      <h3>ลืมเช็กเอาต์</h3>
      <label>เวลาออกจริง (เวลาไทย) <input type="datetime-local" name="time" required></label>
      <label>เหตุผล <input name="reason" maxlength="500" required></label>
      <button type="submit">ส่งให้หัวหน้าตรวจ</button>
    </form>
    <div class="actions">
      <button type="button" data-test-action="CHECK_IN">เช็กอินจำลอง</button>
      <button type="button" class="checkout" data-test-action="CHECK_OUT">เช็กเอาต์จำลอง</button>
    </div>
  </section>
  <form class="card" id="registration" hidden>
    <h2>สมัครพนักงานใหม่</h2>
    <p class="hint">หน้านี้ใช้ข้อมูลและเอกสารจำลองสำหรับทดสอบเท่านั้น เพิ่มบัญชีธนาคารภายหลังได้</p>
    <label>ชื่อ <input name="firstName" autocomplete="given-name" maxlength="100" required></label>
    <label>นามสกุล <input name="lastName" autocomplete="family-name" maxlength="100" required></label>
    <label>ชื่อเล่น <input name="nickname" autocomplete="nickname" maxlength="100" required></label>
    <label>วันเดือนปีเกิด (ไม่บังคับ) <input name="birthDate" type="date" autocomplete="bday"></label>
    <label><input name="birthdayGreeting" type="checkbox"> แสดงคำอวยพรเมื่อฉันเช็กอินในวันเกิด</label>
    <label>เพศ (ไม่บังคับ)
      <select name="gender"><option value="">ไม่ระบุ</option><option value="man">ชาย</option><option value="woman">หญิง</option><option value="another">เพศอื่น / นอนไบนารี</option></select>
    </label>
    <label>สาขาที่สมัคร <select name="option" required></select></label>
    <label>ประเภทเอกสาร <select name="documentType" required><option value="">เลือกประเภท</option><option value="id_card">บัตรประชาชน</option><option value="passport">พาสปอร์ต</option></select></label>
    <label>แนบเอกสารจำลอง <input name="document" type="file" accept="image/jpeg,image/png,application/pdf" required></label>
    <p class="hint">รองรับ JPG, PNG และ PDF ขนาดไม่เกิน 750 KB</p>
    <button type="submit">ส่งใบสมัคร</button>
  </form>
  <form class="card" id="pair" hidden>
    <label>รหัสผูกบัญชีทดสอบ <input name="code" autocomplete="off" required maxlength="32"></label>
    <button type="submit">ผูกบัญชี</button>
  </form>
  <section class="card" id="application-review" hidden>
    <h2>ใบสมัครพนักงานจำลอง</h2>
    <div id="application-list"></div>
  </section>
  <section class="card" id="checkout-review" hidden>
    <h2>คำขอแก้เวลาออกงาน</h2>
    <div id="review-list"></div>
  </section>
  <dialog id="capture">
    <h2>ถ่ายเซลฟี่ด้วยกล้องหน้า</h2>
    <p>มองตรง เห็นตาทั้งสองข้าง และให้ใบหน้าอยู่ครบในภาพ</p>
    <video id="selfie-preview" autoplay playsinline muted></video>
    <p id="photo-status" role="status"></p>
    <div class="actions">
      <button id="take-selfie" type="button" disabled>ถ่ายรูป</button>
      <button id="cancel-selfie" class="checkout" type="button">ยกเลิก</button>
    </div>
  </dialog>
</main>
<script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
<script>
const button = document.getElementById('sign-in');
const status = document.getElementById('status');
const greeting = document.getElementById('greeting');
const welcomeNote = document.getElementById('welcome-note');
const languageSelect = document.getElementById('welcome-language');
const welcome = {
  th: {
    team: { general: 'สวัสดีทีมของเรา', office: 'สวัสดีทีมออฟฟิศ', retail: 'สวัสดีทีมหน้าร้าน' },
    messages: [
      'ขอให้วันนี้เป็นวันที่ดีนะ ค่อย ๆ ทำทีละอย่าง เราเป็นกำลังใจให้ 🌿',
      'เริ่มวันใหม่ด้วยรอยยิ้ม ขอให้วันนี้งานราบรื่นนะ 🌼',
      'ขอบคุณที่มาช่วยกันวันนี้ ขอให้มีเรื่องดี ๆ ระหว่างวันนะ 💚',
    ],
    checkAccount: 'ตรวจบัญชี LINE', in: 'เช็กอินจำลอง', out: 'เช็กเอาต์จำลอง',
  },
  lo: {
    team: { general: 'ສະບາຍດີທີມຂອງເຮົາ', office: 'ສະບາຍດີທີມຫ້ອງການ', retail: 'ສະບາຍດີທີມໜ້າຮ້ານ' },
    messages: [
      'ຂໍໃຫ້ມື້ນີ້ເປັນມື້ທີ່ດີ ຄ່ອຍໆເຮັດເທື່ອລະຢ່າງ ເຮົາເປັນກຳລັງໃຈໃຫ້ 🌿',
      'ເລີ່ມມື້ໃໝ່ດ້ວຍຮອຍຍິ້ມ ຂໍໃຫ້ວຽກມື້ນີ້ລາບລື່ນ 🌼',
      'ຂອບໃຈທີ່ມາຊ່ວຍກັນມື້ນີ້ ຂໍໃຫ້ພົບເລື່ອງດີໆ ຕະຫຼອດມື້ 💚',
    ],
    checkAccount: 'ກວດບັນຊີ LINE', in: 'ລົງເວລາເຂົ້າ (ທົດລອງ)', out: 'ລົງເວລາອອກ (ທົດລອງ)',
  },
  my: {
    team: { general: 'အသင်းသားအားလုံး မင်္ဂလာပါ', office: 'ရုံးအဖွဲ့ မင်္ဂလာပါ', retail: 'ဆိုင်အဖွဲ့ မင်္ဂလာပါ' },
    messages: [
      'ဒီနေ့ ကောင်းမွန်တဲ့နေ့လေး ဖြစ်ပါစေ။ တစ်ခုပြီးတစ်ခု လုပ်သွားပါ။ အားပေးနေပါတယ် 🌿',
      'နေ့သစ်ကို အပြုံးနဲ့ စတင်လိုက်ပါ။ ဒီနေ့ အလုပ်အဆင်ပြေပါစေ 🌼',
      'ဒီနေ့ အတူတူ ကူညီလုပ်ကိုင်ပေးလို့ ကျေးဇူးတင်ပါတယ်။ ကောင်းတဲ့အရာလေးတွေ ကြုံတွေ့ပါစေ 💚',
    ],
    checkAccount: 'LINE အကောင့် စစ်ဆေးရန်', in: 'အလုပ်ဝင်ချိန် (စမ်းသပ်)', out: 'အလုပ်ဆင်းချိန် (စမ်းသပ်)',
  },
};
let selectedLanguage;
try { selectedLanguage = localStorage.getItem('hr-welcome-language'); } catch {}
const deviceLanguages = (navigator.languages || [navigator.language]).map(value => value?.split('-')[0].toLowerCase());
let language = Object.hasOwn(welcome, selectedLanguage) ? selectedLanguage :
  deviceLanguages.find(value => Object.hasOwn(welcome, value)) || 'th';
const messageIndex = Math.floor(Math.random() * welcome.th.messages.length);
let welcomeTeam = 'general';

function renderWelcome() {
  const copy = welcome[language];
  languageSelect.value = language;
  greeting.lang = welcomeNote.lang = button.lang = language;
  greeting.textContent = copy.team[welcomeTeam] + ' ☀️';
  welcomeNote.textContent = copy.messages[messageIndex];
  button.textContent = copy.checkAccount;
  const checkIn = document.querySelector('[data-test-action="CHECK_IN"]');
  const checkOut = document.querySelector('[data-test-action="CHECK_OUT"]');
  checkIn.lang = checkOut.lang = language;
  checkIn.textContent = copy.in;
  checkOut.textContent = copy.out;
}

languageSelect.addEventListener('change', () => {
  language = languageSelect.value;
  try { localStorage.setItem('hr-welcome-language', language); } catch {}
  renderWelcome();
});
renderWelcome();
const renew = document.getElementById('renew-session');
renew.addEventListener('click', () => {
  try {
    liff.logout();
    liff.login({ redirectUri: window.location.origin + '/liff/' });
  } catch {
    status.textContent = 'เริ่มเซสชันใหม่ไม่ได้ กรุณาเปิดจากลิงก์ LIFF ทดสอบ';
  }
});
const pair = document.getElementById('pair');
const registration = document.getElementById('registration');
const applicationReview = document.getElementById('application-review');
const applicationList = document.getElementById('application-list');

async function loadApplicationReview() {
  const result = await fetch('/api/staging/application-review', { headers: requestHeaders() });
  if (!result.ok) return;
  const { applications } = await result.json();
  applicationReview.hidden = false;
  applicationList.replaceChildren();
  if (!applications.length) applicationList.textContent = 'ยังไม่มีใบสมัครรอตรวจ';
  for (const application of applications) {
    const item = document.createElement('article');
    item.className = 'card';
    const name = document.createElement('p');
    name.textContent = application.first_name + ' ' + application.last_name + ' (' + application.nickname + ') · ' + application.label;
    item.append(name);
    for (const [decision, label] of [['APPROVED', 'อนุมัติ'], ['REJECTED', 'ปฏิเสธ']]) {
      const control = document.createElement('button');
      control.type = 'button';
      control.textContent = label;
      control.onclick = async () => {
        if (!window.confirm(label + 'ใบสมัครนี้?')) return;
        try {
          const result = await fetch('/api/staging/application-review', {
            method: 'POST', headers: requestHeaders(), body: JSON.stringify({id: application.application_id, decision}),
          });
          status.textContent = result.ok ? 'บันทึกผลตรวจใบสมัครแล้ว' : 'บันทึกผลไม่ได้ กรุณาโหลดรายการใหม่';
          await loadApplicationReview();
        } catch {
          status.textContent = 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง';
        }
      };
      item.append(control);
    }
    applicationList.append(item);
  }
}
const applicationStatus = { PENDING: 'ส่งใบสมัครแล้ว รอตรวจ', APPROVED: 'ใบสมัครได้รับอนุมัติแล้ว', REJECTED: 'ใบสมัครไม่ผ่านการอนุมัติ' };

async function showRegistration() {
  const result = await fetch('/api/staging/registration', {headers: requestHeaders()});
  if (!result.ok) throw new Error('registration unavailable');
  const data = await result.json();
  if (data.application) {
    registration.hidden = true;
    status.textContent = applicationStatus[data.application.status];
    return;
  }
  if (!data.options.length) {
    status.textContent = 'ยังไม่มีสาขาเปิดรับสมัคร กรุณาติดต่อผู้ดูแล';
    return;
  }
  registration.elements.option.replaceChildren(new Option('เลือกสาขา', ''));
  for (const item of data.options) registration.elements.option.add(new Option(item.label, item.option_id));
  registration.hidden = false;
  status.textContent = 'ยืนยัน LINE แล้ว กรอกใบสมัครได้เลย';
}
registration.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = registration.elements;
  const file = fields.document.files[0];
  if (!file || file.size > 750000) {
    status.textContent = 'กรุณาเลือกเอกสารขนาดไม่เกิน 750 KB';
    return;
  }
  const submit = registration.querySelector('button');
  submit.disabled = true;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    const result = await fetch('/api/staging/registration', {
      method: 'POST', headers: requestHeaders(),
      body: JSON.stringify({
        firstName: fields.firstName.value, lastName: fields.lastName.value, nickname: fields.nickname.value,
        birthDate: fields.birthDate.value, birthdayGreeting: fields.birthdayGreeting.checked,
        gender: fields.gender.value, option: fields.option.value, documentType: fields.documentType.value,
        documentBase64: btoa(binary),
      }),
    });
    const data = await result.json();
    if (!result.ok) {
      status.textContent = 'ส่งใบสมัครไม่ได้ ตรวจวันเกิด สาขา และประเภทไฟล์ แล้วลองอีกครั้ง';
      return;
    }
    registration.reset();
    registration.hidden = true;
    status.textContent = applicationStatus[data.application.status];
  } catch {
    status.textContent = 'ยังยืนยันการส่งไม่ได้ กดส่งอีกครั้งเพื่อตรวจผล';
  } finally { submit.disabled = false; }
});
const attendance = document.getElementById('test-attendance');
const pending = new Map();
const officeWorkday = document.getElementById('office-workday');
const latestAttendance = document.getElementById('latest-attendance');

function renderWorkday(schedule, latest) {
  officeWorkday.hidden = !schedule;
  if (schedule?.kind === 'standard') {
    officeWorkday.textContent = 'กะมาตรฐานวันนี้ ' + schedule.startTime + '–' + schedule.endTime +
      ' น. พัก ' + schedule.breakMinutes + ' นาที';
  } else if (schedule) {
    officeWorkday.textContent = schedule.kind === 'no_default_shift' ? 'วันนี้ไม่มีกะมาตรฐานออฟฟิศ' : 'ยังไม่มีข้อมูลปฏิทินออฟฟิศสำหรับวันนี้';
  }
  latestAttendance.hidden = !latest;
  if (latest) {
    latestAttendance.textContent = 'ล่าสุด ' + (latest.action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์') +
      ' ' + formatThaiTime(latest.recorded_at);
  }
}
const manual = document.getElementById('manual-checkout');
const review = document.getElementById('checkout-review');
const reviewList = document.getElementById('review-list');
const formatThaiTime = (time) => new Date(time).toLocaleString('th-TH', {timeZone: 'Asia/Bangkok'});
const requestHeaders = () => ({Authorization: 'Bearer ' + liff.getIDToken(), 'Content-Type': 'application/json'});
manual.hidden = true;
manual.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = manual.querySelector('button');
  submit.disabled = true;
  try {
    const result = await fetch('/api/staging/checkout-request', {
      method: 'POST', headers: requestHeaders(),
      body: JSON.stringify({checkoutTime: manual.elements.time.value, reason: manual.elements.reason.value}),
    });
    const data = await result.json();
    const outcomes = {PENDING:'ส่งแล้ว รอหัวหน้าตรวจ', APPROVED:'คำขอนี้อนุมัติแล้ว', REJECTED:'คำขอนี้ถูกปฏิเสธ'};
    status.textContent = result.ok ? outcomes[data.decision] : 'ส่งคำขอไม่ได้ ตรวจเวลาออกและเหตุผลอีกครั้ง';
    if (result.ok) manual.reset();
  } catch {
    status.textContent = 'ส่งคำขอไม่สำเร็จ กรุณาลองอีกครั้ง';
  } finally {
    submit.disabled = false;
  }
});

async function loadCheckoutReview() {
  const result = await fetch('/api/staging/checkout-review', {headers: requestHeaders()});
  if (!result.ok) return;
  const { requests } = await result.json();
  review.hidden = false;
  reviewList.replaceChildren();
  if (!requests.length) reviewList.textContent = 'ยังไม่มีคำขอ';
  for (const row of requests) {
    const card = document.createElement('article');
    card.className = 'card';
    const title = document.createElement('strong');
    title.textContent = 'พนักงานระบุเวลาเอง · ลืมเช็กเอาต์';
    const details = document.createElement('p');
    const states = {PENDING:'รอตรวจ', APPROVED:'อนุมัติแล้ว', REJECTED:'ปฏิเสธแล้ว'};
    details.textContent = row.employee_code + ' · ' + formatThaiTime(row.requested_checkout_at) +
      ' · ' + row.reason + ' · ' + states[row.decision];
    card.append(title, details);
    if (row.decision === 'PENDING') {
      for (const [decision, label] of [['APPROVED', 'อนุมัติ'], ['REJECTED', 'ปฏิเสธ']]) {
        const control = document.createElement('button');
        control.type = 'button';
        control.textContent = label;
        control.onclick = async () => {
          if (!window.confirm(label + 'คำขอนี้?')) return;
          control.disabled = true;
          try {
            const changed = await fetch('/api/staging/checkout-review', {
              method: 'POST', headers: requestHeaders(), body: JSON.stringify({ id: row.check_in_id, decision }),
            });
            status.textContent = changed.ok ? 'บันทึกผลตรวจแล้ว' : 'บันทึกผลไม่ได้ อาจมีการลงเวลาแล้ว';
            await loadCheckoutReview();
          } catch {
            status.textContent = 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง';
          } finally {
            control.disabled = false;
          }
        };
        card.append(control);
      }
    }
    reviewList.append(card);
  }
}
const reminder = document.getElementById('checkout-reminder');
let reminderTimer;
let dismissedCheckIn;
let openCheckIn;

function setOpenCheckIn(value) {
  clearTimeout(reminderTimer);
  openCheckIn = value;
  manual.hidden = !value;
  reminder.hidden = true;
  if (!openCheckIn || dismissedCheckIn === openCheckIn) return;
  const elapsed = Date.now() - Date.parse(openCheckIn);
  if (!Number.isFinite(elapsed)) return;
  const remaining = 11 * 3600000 - elapsed;
  if (remaining <= 0) reminder.hidden = false;
  else reminderTimer = setTimeout(() => setOpenCheckIn(openCheckIn), remaining);
}

document.getElementById('still-working').onclick = () => {
  dismissedCheckIn = openCheckIn;
  setOpenCheckIn(openCheckIn);
};
const capture = document.getElementById('capture');
const preview = document.getElementById('selfie-preview');
const take = document.getElementById('take-selfie');
const photoStatus = document.getElementById('photo-status');
document.getElementById('cancel-selfie').onclick = () => capture.close();
let detectorPromise;

function getFaceDetector() {
  detectorPromise ||= import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/+esm')
    .then(async ({ FilesetResolver, FaceDetector }) => {
      const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm');
      return FaceDetector.createFromOptions(vision, {
        baseOptions: {modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite'},
        runningMode: 'IMAGE', minDetectionConfidence: 0.65,
      });
    }).catch(error => { detectorPromise = undefined; throw error; });
  return detectorPromise;
}

function inspectSelfie(canvas, context, detector) {
  const { width, height } = canvas;
  const faces = detector.detect(canvas).detections;
  if (faces.length !== 1) return 'ให้มีใบหน้าคนเดียวอยู่กลางภาพ';
  const { boundingBox: face, keypoints } = faces[0];
  const eyes = keypoints.slice(0, 2);
  const centered = face.originX >= width * .045 && face.originY >= height * .045 &&
    face.originX + face.width <= width * .955 && face.originY + face.height <= height * .955;
  if (!centered || face.width < width * .24 || eyes.length !== 2 ||
      eyes.some(eye => eye.x < .08 || eye.x > .92 || eye.y < .08 || eye.y > .85) ||
      Math.abs(eyes[0].x - eyes[1].x) < .08 || Math.abs(eyes[0].y - eyes[1].y) > .10) {
    return 'ขยับหน้าให้อยู่กลางภาพและมองตรง ให้เห็นตาทั้งสองข้าง';
  }
  const pixels = context.getImageData(face.originX, face.originY, face.width, face.height);
  const gray = Array.from({ length: pixels.width * pixels.height }, (_, i) =>
    .299 * pixels.data[i * 4] + .587 * pixels.data[i * 4 + 1] + .114 * pixels.data[i * 4 + 2]);
  const average = gray.reduce((sum, value) => sum + value, 0) / gray.length;
  if (average < 45 || average > 225) return 'ปรับแสงให้เห็นใบหน้าชัดขึ้น';
  let sum = 0, squares = 0, count = 0;
  for (let y = 1; y < pixels.height - 1; y++) {
    for (let x = 1; x < pixels.width - 1; x++) {
      const i = y * pixels.width + x;
      const edge = gray[i - 1] + gray[i + 1] + gray[i - pixels.width] + gray[i + pixels.width] - 4 * gray[i];
      sum += edge;
      squares += edge * edge;
      count++;
    }
  }
  if (squares / count - (sum / count) ** 2 < 24) return 'ภาพเบลอ ถือกล้องให้นิ่งแล้วถ่ายใหม่';
  return '';
}

function takeFreshSelfie() {
  return new Promise((resolve, reject) => {
    let stream;
    let photo;
    let failure;
    photoStatus.textContent = 'กำลังเปิดกล้องและโหลดตัวตรวจรูป…';
    take.disabled = true;
    capture.showModal();
    capture.addEventListener('close', () => {
      stream?.getTracks().forEach(track => track.stop());
      preview.srcObject = null;
      take.onclick = null;
      if (failure) reject(failure);
      else resolve(photo);
    }, { once: true });
    Promise.all([
      navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { exact: 'user' } } })
        .then(value => {
          if (!capture.open) { value.getTracks().forEach(track => track.stop()); return; }
          stream = value;
          preview.srcObject = value;
          return preview.play();
        }),
      getFaceDetector(),
    ]).then(([, detector]) => {
      if (!capture.open) return;
      photoStatus.textContent = '';
      take.disabled = false;
      take.onclick = () => {
        if (!preview.videoWidth) return;
        try {
          const canvas = document.createElement('canvas');
          const scale = Math.min(1, 480 / Math.max(preview.videoWidth, preview.videoHeight));
          canvas.width = Math.round(preview.videoWidth * scale);
          canvas.height = Math.round(preview.videoHeight * scale);
          const context = canvas.getContext('2d', { willReadFrequently: true });
          context.drawImage(preview, 0, 0, canvas.width, canvas.height);
          const hint = inspectSelfie(canvas, context, detector);
          if (hint) { photoStatus.textContent = hint; return; }
          photo = canvas.toDataURL('image/jpeg', .72).split(',')[1];
          capture.close();
        } catch {
          photoStatus.textContent = 'ยังตรวจรูปไม่ได้ กรุณาลองถ่ายใหม่';
        }
      };
    }).catch(() => {
      if (!capture.open) return;
      failure = new Error('เปิดกล้องหน้าหรือระบบตรวจรูปไม่สำเร็จ กรุณาตรวจสิทธิ์กล้องและการเชื่อมต่อ');
      capture.close();
    });
  });
}

function readLocation() {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      ({coords}) => resolve({latitude:coords.latitude, longitude:coords.longitude, accuracy:coords.accuracy}),
      () => reject(new Error('อ่านตำแหน่งไม่ได้ กรุณาอนุญาตตำแหน่งและลองใหม่')),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 },
    );
  });
}
function greetEmployee(employee) {
  welcomeTeam = employee.payroll_group === 'office' ? 'office' : 'retail';
  renderWelcome();
}
attendance.addEventListener('click', async event => {
  const action = event.target.dataset.testAction;
  if (!action) return;
  const buttons = attendance.querySelectorAll('button');
  buttons.forEach(item => { item.disabled = true; });
  try {
    let payload = pending.get(action);
    if (!payload) {
      status.textContent = 'กำลังอ่านตำแหน่ง…';
      const location = await readLocation();
      const selfie = await takeFreshSelfie();
      if (!selfie) { status.textContent = 'ยกเลิกการลงเวลา'; return; }
      payload = { action, key: crypto.randomUUID(), ...location, selfie };
      pending.set(action, payload);
    }
    status.textContent = 'กำลังบันทึก…';
    const send = () => fetch('/api/staging/attendance', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + liff.getIDToken(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let result = await send();
    let data = await result.json();
    if (data.error === 'confirm_early_checkout') {
      const hours = Math.floor(data.remaining_minutes / 60);
      const minutes = data.remaining_minutes % 60;
      if (!window.confirm('ยังไม่ครบ 9 ชั่วโมง เหลือ ' + hours + ' ชม. ' + minutes + ' นาที แน่ใจไหมว่าจะเช็กเอาต์?')) {
        pending.delete(action);
        status.textContent = 'ยังไม่ได้เช็กเอาต์';
        return;
      }
      payload.confirmedCheckIn = data.check_in_id;
      result = await send();
      data = await result.json();
    }
    if (result.status < 500 && result.status !== 401) pending.delete(action);
    if (data.event) {
      if (result.ok) {
        latestAttendance.hidden = false;
        latestAttendance.textContent = 'ล่าสุด ' + (action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์') + ' ' + formatThaiTime(data.event.recorded_at);
      }
      const time = formatThaiTime(data.event.recorded_at);
      if (result.ok) setOpenCheckIn(action === 'CHECK_IN' ? data.event.recorded_at : null);
      const label = action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์';
      status.textContent = result.ok ? label + 'จำลองสำเร็จ ' + time : label + 'ไว้แล้วเมื่อ ' + time;
    } else {
      const messages = {
        attendance_conflict: 'ยังเช็กเอาต์ไม่ได้ กรุณาเช็กอินก่อน',
        outside_branch: 'อยู่นอกรัศมีสาขา กรุณาเข้าใกล้จุดลงเวลาแล้วลองใหม่',
        gps_accuracy_required: 'ตำแหน่งยังคลาดเคลื่อน กรุณาไปจุดที่เปิดโล่งแล้วลองใหม่',
        branch_gps_unavailable: 'ยังไม่ได้ตั้งพิกัดสำหรับสาขานี้',
        selfie_required: 'ระบบยังรับรูปไม่สำเร็จ กรุณาถ่ายใหม่',
        line_login_required: 'กรุณาตรวจบัญชี LINE อีกครั้ง',
      };
      status.textContent = messages[data.error] || 'ยังยืนยันผลไม่ได้ กดปุ่มเดิมเพื่อตรวจรายการอีกครั้ง';
    }
  } catch (error) {
    status.textContent = error instanceof TypeError ? 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง' : error.message;
  } finally {
    buttons.forEach(item => { item.disabled = false; });
  }
});
pair.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = pair.querySelector('button');
  submit.disabled = true;
  try {
    const result = await fetch('/api/staging/pair', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + liff.getIDToken(), 'Content-Type': 'text/plain' },
      body: pair.elements.code.value.trim(),
    });
    if (result.ok) {
      const { employee } = await result.json();
      greetEmployee(employee);
      pair.reset();
      pair.hidden = true;
      attendance.hidden = false;
      status.textContent = 'ผูกบัญชีพนักงานจำลองสำเร็จ';
    } else {
      status.textContent = 'ผูกบัญชีไม่สำเร็จ กรุณาตรวจรหัสหรือขอรหัสใหม่';
    }
  } catch {
    status.textContent = 'เชื่อมต่อไม่ได้ กรุณาลองอีกครั้ง';
  } finally {
    submit.disabled = false;
  }
});
button.addEventListener('click', async () => {
  button.disabled = true;
  renew.hidden = true;
  status.textContent = 'กำลังตรวจบัญชี…';
  try {
    await liff.init({ liffId: ${JSON.stringify(env.HR_LIFF_ID)} });
    if (!liff.isLoggedIn()) {
      liff.login();
      return;
    }
    const token = liff.getIDToken();
    if (!token) throw new Error('LINE ID token missing');
    const result = await fetch('/api/me', { headers: { Authorization: 'Bearer ' + token } });
    if (result.ok) {
      const { employee, openCheckIn, latestAttendance, officeSchedule } = await result.json();
      greetEmployee(employee);
      setOpenCheckIn(openCheckIn);
      renderWorkday(officeSchedule, latestAttendance);
      if (['OWNER', 'MANAGER'].includes(employee.role)) {
        await Promise.all([loadCheckoutReview(), loadApplicationReview()]);
      }
      attendance.hidden = !employee.employee_code.startsWith('TEST-') || !employee.home_branch_id.startsWith('TEST-') ||
        employee.role !== 'STAFF';
      status.textContent = 'ยืนยันบัญชีทดสอบสำเร็จ';
    }
    else if (result.status === 403) {
      await showRegistration();
    }
    else if (result.status === 401) {
      renew.hidden = liff.isInClient();
      status.textContent = renew.hidden
        ? 'LINE ไม่ยืนยันเซสชันนี้ กรุณาปิดหน้าแล้วเปิดจากลิงก์ทดสอบอีกครั้ง'
        : 'LINE ไม่ยืนยันเซสชันนี้ กดเข้าสู่ระบบ LINE ใหม่เพื่อเริ่มเซสชันใหม่';
    }
    else status.textContent = 'ระบบตรวจบัญชี LINE ไม่พร้อมชั่วคราว (503)';
  } catch {
    status.textContent = 'เปิดผ่านลิงก์ LIFF ทดสอบแล้วลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
});
</script>
</body>
</html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/liff/') return liffPage(env);
    const operation = env.HR_ENVIRONMENT === 'staging' ? new Map([
      ['POST /api/staging/pair', 'pair'],
      ['GET /api/staging/registration', 'registration-options'],
      ['POST /api/staging/registration', 'registration'],
      ['GET /api/staging/application-review', 'application-list'],
      ['POST /api/staging/application-review', 'application-decision'],
      ['POST /api/staging/attendance', 'attendance'],
      ['POST /api/staging/checkout-request', 'checkout-request'],
      ['GET /api/staging/checkout-review', 'review-list'],
      ['POST /api/staging/checkout-review', 'review-checkout'],
    ]).get(request.method + ' ' + path) : undefined;
    if (!operation && (request.method !== 'GET' || !['/healthz', '/api/me'].includes(path))) {
      return new Response(null, { status: 404 });
    }

    try {
      if (operation || path === '/api/me') return await readMyEmployee(request, env, operation);
      const ready = await databaseIsReady(env);
      return response({ ready }, ready ? 200 : 503);
    } catch (error) {
      console.warn('HR request failed', { path, type: error?.name });
      if (path === '/healthz') return response({ ready: false }, 503);
      return response({ error: 'service_unavailable' }, 503);
    }
  },
};
