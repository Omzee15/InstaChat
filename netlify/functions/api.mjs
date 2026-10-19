import crypto from 'node:crypto';
import { createBot } from '../../lib/core.js';
import { blobStore } from '../../lib/stores.js';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const h = s => crypto.createHash('sha256').update(String(s)).digest();

export default async (req) => {
  const password = process.env.ADMIN_PASSWORD;
  const given = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!password || !crypto.timingSafeEqual(h(given), h(password))) return json({ error: 'unauthorized' }, 401);

  const bot = createBot({ store: blobStore(), env: process.env });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api/, '');
  try {
    if (path === '/me') {
      const me = await bot.getMe();
      return json({ ...me, live: await bot.isLive(), awaiting: Object.keys(await bot.awaiting()).length });
    }
    if (path === '/media') return json({ media: await bot.listMedia(), live: await bot.isLive() });
    if (path === '/log') return json(await bot.activity());
    if (path === '/live' && req.method === 'POST') { await bot.setLive((await req.json()).live); return json({ live: await bot.isLive() }); }
    if (path === '/poll' && req.method === 'POST') return json(await bot.pollOnce({ budgetMs: 20000 }));
    const m = path.match(/^\/rules\/(\d+)$/);
    if (m && req.method === 'PUT') return json(await bot.saveRule(m[1], await req.json()));
    if (m && req.method === 'DELETE') { await bot.deleteRule(m[1]); return json({}); }
    return json({ error: 'not found' }, 404);
  } catch (e) { console.error(e); return json({ error: e.message }, 500); }
};

export const config = { path: '/api/*' };
