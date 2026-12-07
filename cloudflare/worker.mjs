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

async function readMyEmployee(request, env) {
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

  const employee = await env.HR_DB.prepare(
    'SELECT employee_code, payroll_group, role, home_branch_id FROM employees WHERE line_user_id = ? AND active = 1'
  ).bind(identity.sub).first();
  if (!employee) return response({ error: 'employee_access_required' }, 403);
  return response({ employee });
}

function liffPage(env) {
  if (env.HR_ENVIRONMENT !== 'staging' || !/^\d+-[A-Za-z0-9]+$/.test(env.HR_LIFF_ID ?? '')) {
    return new Response(null, { status: 404 });
  }
  return new Response(`<!doctype html>
<html lang="th">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HR for All | ระบบทดสอบ</title>
<main>
  <h1>HR for All</h1>
  <p>ระบบทดสอบการเข้าสู่ระบบผ่าน LINE</p>
  <button id="sign-in" type="button">ตรวจบัญชี LINE</button>
  <p id="status" role="status"></p>
</main>
<script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
<script>
const button = document.getElementById('sign-in');
const status = document.getElementById('status');
button.addEventListener('click', async () => {
  button.disabled = true;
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
    if (result.ok) status.textContent = 'ยืนยันบัญชีทดสอบสำเร็จ';
    else if (result.status === 403) status.textContent = 'ยืนยัน LINE แล้ว แต่บัญชีนี้ยังไม่มีสิทธิ์ในระบบทดสอบ';
    else if (result.status === 401) status.textContent = 'LINE ไม่ยืนยันเซสชันนี้ กรุณาปิดหน้าแล้วเปิดจากลิงก์ทดสอบอีกครั้ง';
    else status.textContent = 'ระบบตรวจบัญชี LINE ไม่พร้อมชั่วคราว (503)';
  } catch {
    status.textContent = 'เปิดผ่านลิงก์ LIFF ทดสอบแล้วลองอีกครั้ง';
  } finally {
    button.disabled = false;
  }
});
</script>
</html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/liff/') return liffPage(env);
    if (request.method !== 'GET' || !['/healthz', '/api/me'].includes(path)) {
      return new Response(null, { status: 404 });
    }

    try {
      if (path === '/api/me') return await readMyEmployee(request, env);
      const ready = await databaseIsReady(env);
      return response({ ready }, ready ? 200 : 503);
    } catch (error) {
      console.warn('HR request failed', { path, type: error?.name });
      if (path === '/healthz') return response({ ready: false }, 503);
      return response({ error: 'service_unavailable' }, 503);
    }
  },
};
