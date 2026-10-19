import http from 'node:http';
import assert from 'node:assert/strict';
import { createBot } from '../lib/core.js';
import { memoryStore } from '../lib/stores.js';

// ---- fake Instagram ----
const iso = t => new Date(t).toISOString().replace('Z', '+0000');
const fake = { follows: { U1: true, U2: false, U3: true, U4: true }, sent: [], taps: [], rejectTemplates: true, consent: new Set(['U1']) };   // U1 chatted with us before
const t0 = Date.now();
const comments = [
  { id: 'c1', text: '🔥', from: { id: 'U1', username: 'alice' }, timestamp: iso(t0 - 5000) },
  { id: 'c2', text: 'playbook', from: { id: 'U2', username: 'bob' }, timestamp: iso(t0 - 4000) },
  { id: 'c3', text: 'Can you explain how this works with Postgres?', from: { id: 'U3', username: 'carol' }, timestamp: iso(t0 - 3000) },
  { id: 'c4', text: '🙌', from: { id: 'U4', username: 'dave' }, timestamp: iso(t0 - 2000), replies: { data: [{ username: 'om.buildwithom' }] } },
  { id: 'c5', text: 'pinned', from: { id: 'ME', username: 'om.buildwithom' }, timestamp: iso(t0 - 1000) },
];
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); let body = ''; fake.auth = req.headers.authorization;
  req.on('data', d => body += d); req.on('end', () => {
    const j = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const p = u.pathname;
    if (p === '/me') return j({ user_id: 'ME', username: 'om.buildwithom' });
    if (p === '/111/comments') return j({ data: [...comments].reverse() });   // API returns newest first
    if (p === '/me/conversations') fake.taps.forEach(x => fake.consent.add(x.from));
    if (p === '/me/conversations') return j({ data: [{ messages: { data: fake.taps.map(t => ({ message: "I'm following", from: { id: t.from }, created_time: iso(t.at) })) } }] });
    let m;
    if ((m = p.match(/^\/(U\d)$/))) return fake.consent.has(m[1]) ? j({ is_user_follow_business: fake.follows[m[1]] }) : j({ error: { message: 'User consent is required to access user profile' } }, 400);
    if (req.method === 'POST') {
      const b = JSON.parse(body); fake.sent.push({ path: p, ...b });
      if (b.message?.attachment && fake.rejectTemplates) return j({ error: { message: 'template not supported (simulated)' } }, 400);
      return j({ recipient_id: b.recipient?.id || { c1: 'U1', c2: 'U2' }[b.recipient?.comment_id], message_id: 'm' });
    }
    j({}, 404);
  });
});
await new Promise(r => server.listen(0, r));
const env = { GRAPH_BASE: `http://localhost:${server.address().port}`, IG_ACCESS_TOKEN: 'fake', MIN_DELAY: 0, MAX_DELAY: 0 };

const store = memoryStore();
const bot = createBot({ store, env });
await bot.saveRule('111', {
  enabled: true, include_existing: true, reply_enabled: true,
  reply_templates: 'Sent to your DMs {username} 📩\nResource sent, check your DMs 🙌', dm_enabled: true,
  resource_name: 'Startup Playbook', resource_url: 'https://example.com/playbook', gate_enabled: true,
});
const status = async () => Object.fromEntries((await bot.activity()).map(x => [x.username, x.status]));
const dms = () => fake.sent.filter(x => x.path === '/ME/messages');
const ok = name => console.log('  ok -', name);

// 1. dry run (default): previews only, nothing sent, nothing consumed
await bot.pollOnce();
assert.equal(fake.sent.length, 0); ok('dry-run sends nothing');
assert.deepEqual(await status(), { alice: 'dry_run', bob: 'dry_run', carol: 'needs_human' }); ok('dry-run previews alice+bob, flags carol');
await bot.pollOnce(); assert.equal(fake.sent.length, 0); ok('dry-run twice still sends nothing');

// 2. go live
await bot.setLive(true);
await bot.pollOnce();
assert.deepEqual(await status(), { alice: 'sent', bob: 'awaiting_follow', carol: 'needs_human' }); ok('live: alice sent, bob gated, carol needs human');
assert.equal(fake.sent.filter(x => x.path.endsWith('/replies')).length, 2); ok('public replies to alice and bob only');
const aliceDm = dms().find(x => x.recipient.comment_id === 'c1');
assert.match(aliceDm.message.text, /example\.com\/playbook/); ok('follower gets the resource right away');
const bobDms = dms().filter(x => x.recipient.comment_id === 'c2');
assert.ok(bobDms[0].message.attachment && bobDms[1].message.quick_replies); ok('non-follower gets gate (template rejected -> quick reply fallback)');
assert.ok(!bobDms.some(x => JSON.stringify(x).includes('example.com/playbook'))); ok('non-follower did NOT get the link');
const n = fake.sent.length;
await bot.pollOnce(); assert.equal(fake.sent.length, n); ok('no duplicates on the next poll');

// 3. bob taps the button but still does not follow -> gate again
fake.taps.push({ from: 'U2', at: Date.now() + 500 });
await new Promise(r => setTimeout(r, 700));
await bot.pollOnce();
let last = dms().at(-1);
assert.equal(last.recipient.id, 'U2'); assert.ok(JSON.stringify(last).includes('not following yet')); ok('tap while not following -> gate re-sent');
assert.ok(!dms().some(x => x.recipient.id === 'U2' && JSON.stringify(x).includes('example.com'))); ok('still no link');
const n2 = fake.sent.length; await bot.pollOnce(); assert.equal(fake.sent.length, n2); ok('old tap is not counted twice');

// 4. bob follows and taps again -> resource
fake.follows.U2 = true; fake.taps.push({ from: 'U2', at: Date.now() + 500 });
await new Promise(r => setTimeout(r, 700));
await bot.pollOnce();
last = dms().at(-1);
assert.equal(last.recipient.id, 'U2'); assert.match(last.message.text, /example\.com\/playbook/); ok('tap after following -> resource sent');
assert.equal((await status()).bob, 'sent'); assert.equal(Object.keys(await bot.awaiting()).length, 0); ok('bob done, nothing pending');

// 5. webhook path: another unfollowed user, button tap arrives by webhook
await store.updateDoc('awaiting', {}, d => ({ ...d, cX: { comment_id: 'cX', media_id: '111', username: 'eve', igsid: 'U9', state: 'awaiting_follow', gate_sent_at: Date.now() - 1000, attempts: 0 } }));
fake.follows.U9 = true; fake.consent.add('U9');   // writing to us grants consent
await bot.handleWebhook({ entry: [{ id: 'ME', messaging: [{ sender: { id: 'U9' }, postback: { payload: 'IM_FOLLOWING' } }] }] });
assert.equal(dms().at(-1).recipient.id, 'U9'); ok('webhook postback -> resource sent');

// 6. token handling: a refreshed token is used until the env token is replaced
const tokenOf = async (settings, envToken) => {
  const st = memoryStore(); await st.updateDoc('settings', {}, () => settings);
  await createBot({ store: st, env: { ...env, IG_ACCESS_TOKEN: envToken } }).getMe(); return fake.auth;
};
assert.equal(await tokenOf({ token: 'REFRESHED', tokenSeed: 'ENV1' }, 'ENV1'), 'Bearer REFRESHED'); ok('refreshed token is used');
assert.equal(await tokenOf({ token: 'REFRESHED', tokenSeed: 'ENV1' }, 'ENV2'), 'Bearer ENV2'); ok('new env token overrides the stored one');
assert.equal(await tokenOf({}, 'ENV1'), 'Bearer ENV1'); ok('env token used when nothing is stored');

console.log('ALL PASSED'); server.close();
