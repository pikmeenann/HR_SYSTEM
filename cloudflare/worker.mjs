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
  if (!employee) return response({ error: 'employee_access_required' }, 403);
  if (operation === 'attendance') return recordTestAttendance(request, env.HR_DB, employee);
  return response({ employee });
}

async function recordTestAttendance(request, db, employee) {
  if (employee.role !== 'STAFF' || !employee.employee_code.startsWith('TEST-') ||
      !employee.home_branch_id.startsWith('TEST-')) {
    return response({ error: 'test_employee_required' }, 403);
  }

  const match = /^(CHECK_IN|CHECK_OUT) ([a-f0-9-]{36})$/.exec(await request.text());
  if (!match) return response({ error: 'invalid_attendance_request' }, 400);
  const [, action, key] = match;
  const now = new Date();
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const workDate = [dateParts.year, dateParts.month, dateParts.day].join('-');

  await db.prepare(
    "INSERT INTO attendance_events (event_id, employee_code, idempotency_key, action, work_date, recorded_at, branch_id) " +
    "SELECT ?, ?, ?, ?, ?, ?, ? WHERE COALESCE((SELECT action FROM attendance_events WHERE employee_code = ? " +
    "AND work_date = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1), '') = ? " +
    "ON CONFLICT (employee_code, idempotency_key) DO NOTHING"
  ).bind(crypto.randomUUID(), employee.employee_code, key, action, workDate, now.toISOString(),
    employee.home_branch_id, employee.employee_code, workDate, action === 'CHECK_IN' ? '' : 'CHECK_IN').run();

  const event = await db.prepare(
    'SELECT event_id, action, work_date, recorded_at FROM attendance_events WHERE employee_code = ? AND idempotency_key = ?'
  ).bind(employee.employee_code, key).first();
  if (!event || event.action !== action) return response({ error: 'attendance_conflict' }, 409);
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
  #renew-session { margin-top: 10px; }
  #status:not(:empty) { margin-top: 12px; padding: 12px 14px; border-radius: 14px; background: #eef6e8; overflow-wrap: anywhere; }
  #pair input { display: block; width: 100%; margin: 6px 0 10px; border: 1px solid #9caf99; padding: 8px 10px; }
</style>
</head>
<body>
<main>
  <div class="brand"><strong>HR for All</strong><span>ระบบทดสอบ</span></div>
  <header class="hero">
    <h1 id="greeting">สวัสดีทีมของเรา ☀️</h1>
    <p>ขอให้วันนี้เป็นวันที่ดีนะ ค่อย ๆ ทำทีละอย่าง เราเป็นกำลังใจให้ 🌿</p>
  </header>
  <section class="card" aria-label="บัญชีและสถานะ">
    <button id="sign-in" type="button">ตรวจบัญชี LINE</button>
    <p id="status" role="status"></p>
    <button id="renew-session" type="button" hidden>เข้าสู่ระบบ LINE ใหม่</button>
  </section>
  <section class="card" id="test-attendance" hidden>
    <h2>ลงเวลาจำลอง</h2>
    <p class="hint">รายการจะบันทึกในฐานทดสอบ</p>
    <div class="actions">
      <button type="button" data-test-action="CHECK_IN">เช็กอินจำลอง</button>
      <button type="button" class="checkout" data-test-action="CHECK_OUT">เช็กเอาต์จำลอง</button>
    </div>
  </section>
  <form class="card" id="pair" hidden>
    <label>รหัสผูกบัญชีทดสอบ <input name="code" autocomplete="off" required maxlength="32"></label>
    <button type="submit">ผูกบัญชี</button>
  </form>
</main>
<script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
<script>
const button = document.getElementById('sign-in');
const status = document.getElementById('status');
const greeting = document.getElementById('greeting');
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
const attendance = document.getElementById('test-attendance');
const pending = new Map();
function greetEmployee(employee) {
  greeting.textContent = employee.payroll_group === 'office' ? 'สวัสดีทีมออฟฟิศ ☀️' : 'สวัสดีทีมหน้าร้าน ☀️';
}
attendance.addEventListener('click', async event => {
  const action = event.target.dataset.testAction;
  if (!action) return;
  const buttons = attendance.querySelectorAll('button');
  buttons.forEach(item => { item.disabled = true; });
  const key = pending.get(action) || crypto.randomUUID();
  pending.set(action, key);
  status.textContent = 'กำลังบันทึก…';
  try {
    const result = await fetch('/api/staging/attendance', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + liff.getIDToken(), 'Content-Type': 'text/plain' },
      body: action + ' ' + key,
    });
    if (result.ok) {
      const { event: saved } = await result.json();
      pending.delete(action);
      const time = new Date(saved.recorded_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });
      status.textContent = (action === 'CHECK_IN' ? 'เช็กอิน' : 'เช็กเอาต์') + 'จำลองสำเร็จ ' + time;
    } else if (result.status === 409) {
      pending.delete(action);
      status.textContent = 'บันทึกไม่ได้ กรุณาเช็กอินก่อนเช็กเอาต์ หรือรายการนี้บันทึกไปแล้ว';
    } else {
      status.textContent = 'ยังยืนยันผลไม่ได้ กรุณาลองอีกครั้ง';
    }
  } catch {
    status.textContent = 'ยังยืนยันผลไม่ได้ กรุณาลองอีกครั้ง';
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
      const { employee } = await result.json();
      greetEmployee(employee);
      attendance.hidden = !employee.employee_code.startsWith('TEST-') || !employee.home_branch_id.startsWith('TEST-') ||
        employee.role !== 'STAFF';
      status.textContent = 'ยืนยันบัญชีทดสอบสำเร็จ';
    }
    else if (result.status === 403) {
      status.textContent = 'ยืนยัน LINE แล้ว กรุณาใส่รหัสผูกบัญชีทดสอบ';
      pair.hidden = false;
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
    const operation = (request.method === 'POST' && env.HR_ENVIRONMENT === 'staging')
      ? new Map([['/api/staging/pair', 'pair'], ['/api/staging/attendance', 'attendance']]).get(path)
      : undefined;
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
