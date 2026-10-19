import crypto from 'node:crypto';
import { createBot } from '../../lib/core.js';
import { blobStore } from '../../lib/stores.js';

export default async (req, context) => {
  const env = process.env;
  if (req.method === 'GET') {                       // Meta's one-time callback verification
    const q = new URL(req.url).searchParams;
    const ok = env.VERIFY_TOKEN && q.get('hub.verify_token') === env.VERIFY_TOKEN;
    return new Response(ok ? q.get('hub.challenge') : 'forbidden', { status: ok ? 200 : 403 });
  }
  const raw = await req.text();
  if (env.APP_SECRET) {
    const sig = 'sha256=' + crypto.createHmac('sha256', env.APP_SECRET).update(raw).digest('hex');
    if (req.headers.get('x-hub-signature-256') !== sig) return new Response('bad signature', { status: 401 });
  }
  const bot = createBot({ store: blobStore(), env });
  const work = bot.handleWebhook(JSON.parse(raw)).catch(e => console.error('webhook:', e));
  if (context?.waitUntil) context.waitUntil(work); else await work;
  return new Response('ok');
};

export const config = { path: '/webhook' };
