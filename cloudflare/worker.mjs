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
  if (!/^\d+$/.test(env.LINE_LOGIN_CHANNEL_ID ?? '') || !await databaseIsReady(env)) {
    return response({ error: 'service_unavailable' }, 503);
  }

  const verified = await fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({ id_token: token, client_id: env.LINE_LOGIN_CHANNEL_ID }),
  });
  if (verified.status === 400 || verified.status === 401) {
    return response({ error: 'line_login_required' }, 401);
  }
  if (!verified.ok) return response({ error: 'service_unavailable' }, 503);

  const identity = await verified.json();
  if (typeof identity.sub !== 'string' || !identity.sub ||
      identity.aud !== env.LINE_LOGIN_CHANNEL_ID || identity.iss !== 'https://access.line.me' ||
      !Number.isFinite(identity.exp) || identity.exp <= Date.now() / 1000) {
    return response({ error: 'line_login_required' }, 401);
  }

  const employee = await env.HR_DB.prepare(
    'SELECT employee_code, payroll_group, role, home_branch_id FROM employees WHERE line_user_id = ? AND active = 1'
  ).bind(identity.sub).first();
  if (!employee) return response({ error: 'employee_access_required' }, 403);
  return response({ employee });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method !== 'GET' || !['/healthz', '/api/me'].includes(path)) {
      return new Response(null, { status: 404 });
    }

    try {
      if (path === '/api/me') return await readMyEmployee(request, env);
      const ready = await databaseIsReady(env);
      return response({ ready }, ready ? 200 : 503);
    } catch {
      if (path === '/healthz') return response({ ready: false }, 503);
      return response({ error: 'service_unavailable' }, 503);
    }
  },
};
