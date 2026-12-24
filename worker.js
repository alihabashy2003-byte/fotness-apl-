const sbUrl = env => env.SUPABASE_URL || 'https://xmixrymuvgfyqptfbuma.supabase.co';
const sbKey = env => env.SUPABASE_KEY || 'sb_publishable_N_NKsU-u5LlEn0KUMQIT8Q_WnFW3HhY';
async function getAuthedUser(request, env) {
  const r = await fetch(sbUrl(env) + '/auth/v1/user', { headers: { Authorization: request.headers.get('Authorization') || '', apikey: sbKey(env) } });
  return r.ok ? r.json() : null;
}
// true when this user has used up today's allowance (needs the RL KV binding)
async function limited(env, id, max) {
  if (!env.RL) return false;
  const k = id + ':' + new Date().toISOString().slice(0, 10), n = +(await env.RL.get(k)) || 0;
  if (n >= max) return true;
  await env.RL.put(k, String(n + 1), { expirationTtl: 90000 });
  return false;
}
// Cloudflare Worker: POST /api/estimate {q, g} (Google Gemini, free tier); everything else serves ./public
// Needs secret GEMINI_API_KEY. Optional: KV binding RL (daily limit per IP), vars MODEL, DAILY_LIMIT.
async function estimate(request, env) {
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });
  try {
    if (!env.GEMINI_API_KEY) return J({ error: 'missing GEMINI_API_KEY' }, 500);
    if (env.RL) {
      const ip = request.headers.get('CF-Connecting-IP') || 'x';
      const key = ip + ':' + new Date().toISOString().slice(0, 10);
      const n = +(await env.RL.get(key)) || 0;
      if (n >= (+env.DAILY_LIMIT || 30)) return J({ error: 'limit' }, 429);
      await env.RL.put(key, String(n + 1), { expirationTtl: 90000 });
    }
    const b = await request.json();
    const q = String(b.q || '').slice(0, 200).trim();
    const g = Math.min(5000, Math.max(0, +b.g || 0));
    if (!q) return J({ error: 'empty' }, 400);
    const prompt = 'Find accurate nutrition data for this food or meal: "' + q + '"' +
      (g ? '. Amount eaten: ' + g + ' g' : '. No amount given: assume one typical serving') +
      '. Egyptian and international foods are both common. Reply ONLY with JSON {"items":[{"name":"short name with amount","kcal":0,"p":0,"c":0,"f":0}]} giving totals for the amount eaten; p, c, f in grams, numbers only.';
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + (env.MODEL || 'gemini-3.5-flash-lite') + ':generateContent';
    const call = (tools) => fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' }, ...(tools ? { tools: [{ google_search: {} }] } : {}) })
    });
    let r = await call(true);
    if (!r.ok) r = await call(false); // free tier may not allow web search: fall back to the model's own knowledge
    if (!r.ok) return J({ error: 'upstream ' + r.status, detail: (await r.text()).slice(0, 300) }, 502);
    const d = await r.json();
    const text = ((d.candidates || [])[0]?.content?.parts || []).map(p => p.text || '').join('');
    let o;
    try { o = JSON.parse(text); } catch { try { o = JSON.parse((text.match(/\{[\s\S]*\}/) || [''])[0]); } catch {} }
    if (!Array.isArray(o?.items)) return J({ error: 'bad AI response' }, 502);
    const items = o.items.filter(Boolean).slice(0, 8).map(i => ({ name: String(i.name).slice(0, 80), kcal: +i.kcal || 0, p: +i.p || 0, c: +i.c || 0, f: +i.f || 0 }));
    return J({ items });
  } catch (e) { return J({ error: 'fail', detail: String(e).slice(0, 200) }, 500); }
}

// Signed-in users only: registers the email in n8n if needed, then has n8n generate and email the plan
async function plan(request, env) {
  const J = (o, s = 200) => Response.json(o, { status: s });
  const user = await getAuthedUser(request, env);
  if (!user) return J({ error: 'Sign in again' }, 401);
  if (await limited(env, 'p:' + user.id, 5)) return J({ error: 'Daily limit reached' }, 429);
  const b = await request.json().catch(() => ({}));
  const hook = (path, body) => fetch((env.N8N_BASE || 'https://alihabashy.app.n8n.cloud/webhook') + '/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-toned-secret': env.N8N_SECRET || '' }, body: JSON.stringify(body) });
  const email = user.email, name = user.user_metadata?.name || email.split('@')[0];
  let a = await hook('toned-auth-sync', { event: 'login', email });
  if (a.status === 404) a = await hook('toned-auth-sync', { event: 'signup', email, name, language: 'en' });
  if (!a.ok) return J({ error: 'n8n account step failed (' + a.status + ')' }, 502);
  const p = await hook('toned-generate-meal-plan', { email, mode: b.mode === 'bulking' ? 'bulking' : 'cutting', dietary_notes: String(b.notes || '').slice(0, 300), targets: b.targets });
  const out = await p.json().catch(() => null);
  return p.ok && out?.status === 'ok' ? J({ sent: true }) : J({ error: 'n8n plan failed (' + p.status + ')' }, 502);
}

// A signed-in coach creates a ready-to-use client login
async function newClient(request, env) {
  const J = (o, s = 200) => Response.json(o, { status: s }), SB = sbUrl(env), key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return J({ error: 'SUPABASE_SERVICE_ROLE_KEY is not set in Cloudflare' }, 500);
  const h = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  const me = await fetch(SB + '/auth/v1/user', { headers: { apikey: key, Authorization: request.headers.get('Authorization') || '' } });
  if (!me.ok) return J({ error: 'Sign in again' }, 401);
  const coach = (await me.json()).id;
  if (await limited(env, 'c:' + coach, 20)) return J({ error: 'Daily limit reached' }, 429);
  const rows = await (await fetch(SB + '/rest/v1/t_app?select=role&id=eq.' + coach, { headers: h })).json();
  if (rows[0]?.role !== 'coach') return J({ error: 'Coaches only' }, 403);
  const b = await request.json().catch(() => ({})), name = String(b.name || '').trim().slice(0, 60), email = String(b.email || '').trim().toLowerCase();
  if (!name || !email.includes('@')) return J({ error: 'Enter a name and email' }, 400);
  const password = [...crypto.getRandomValues(new Uint8Array(10))].map(n => 'abcdefghjkmnpqrstuvwxyz23456789'[n % 31]).join('');
  const made = await fetch(SB + '/auth/v1/admin/users', { method: 'POST', headers: h, body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { name, role: 'client' } }) });
  const user = await made.json();
  if (!made.ok) return J({ error: user.msg || user.message || 'Could not create login' }, 400);
  const row = await fetch(SB + '/rest/v1/t_app', { method: 'POST', headers: h, body: JSON.stringify({ id: user.id, name, role: 'client', coach_id: coach }) });
  if (!row.ok) { await fetch(SB + '/auth/v1/admin/users/' + user.id, { method: 'DELETE', headers: h }); return J({ error: 'Database setup missing: run supabase.sql' }, 500); }
  return J({ email, password });
}

// Weekly review: only numbers are sent to Gemini, never names or emails
async function insight(request, env) {
  const user = await getAuthedUser(request, env);
  if (!user) return Response.json({ error: 'Sign in first' }, { status: 401 });
  if (await limited(env, 'i:' + user.id, 20)) return Response.json({ error: 'Daily limit reached' }, { status: 429 });
  const b = await request.json().catch(() => ({}));
  const s = Object.fromEntries(['days', 'kcal', 'protein', 'steps', 'workouts', 'weight', 'change'].map(k => [k, +b.stats?.[k] || 0]));
  const prompt = 'Fitness coach note on this 7-day summary (0 means not logged): ' + JSON.stringify(s) + '. Three short supportive sentences in ' + (b.lang === 'eg' ? 'Egyptian Arabic' : 'English') + '. No medical advice and no crash dieting.';
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + (env.MODEL || 'gemini-3.5-flash-lite') + ':generateContent', { method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) });
  if (!r.ok) return Response.json({ error: 'Gemini error ' + r.status }, { status: 502 });
  const text = ((await r.json()).candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  return Response.json({ text });
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === '/api/estimate') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!(await getAuthedUser(request, env))) return Response.json({ error: 'Sign in first' }, { status: 401 });
      return estimate(request, env);
    }
    if (u.pathname === '/api/insight' && request.method === 'POST') return insight(request, env).catch(() => Response.json({ error: 'Could not reach Gemini' }, { status: 502 }));
    if (u.pathname === '/api/plan' && request.method === 'POST') return plan(request, env).catch(() => Response.json({ error: 'Could not reach n8n' }, { status: 502 }));
    if (u.pathname === '/api/client' && request.method === 'POST') return newClient(request, env).catch(() => Response.json({ error: 'Could not create login' }, { status: 502 }));
    return env.ASSETS.fetch(request);
  }
};
