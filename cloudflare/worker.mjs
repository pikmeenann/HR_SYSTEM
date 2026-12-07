function statusResponse(ready) {
  return Response.json({ ready }, {
    status: ready ? 200 : 503,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' || new URL(request.url).pathname !== '/healthz') {
      return new Response(null, { status: 404 });
    }

    try {
      const configured = ['staging', 'production'].includes(env.HR_ENVIRONMENT);
      if (!configured || !env.HR_DB) return statusResponse(false);
      const { name } = await env.HR_DB
        .prepare('SELECT name FROM database_environment WHERE id = 1')
        .first() ?? {};
      return statusResponse(name === env.HR_ENVIRONMENT);
    } catch {
      return statusResponse(false);
    }
  },
};
