// Bot logic: comment -> public reply -> DM (resource, or follow gate with button) -> re-check on button tap.
// Storage and HTTP are injected so the same code runs in Netlify Functions and in tests.

const FOLLOW_BTN = "I'm following ✅";
const DEFAULT_GATE = 'Hey {username}! 👋 Your resource is ready. I can only send it to my followers, so make sure you are following me, then tap the button below!';
const STILL_NOT = 'Looks like you are not following yet 🙈 Follow me first, then tap the button again and I will send the resource!';
const LEAD_TTL = 7 * 24 * 3600 * 1000;

const pick = a => a[Math.floor(Math.random() * a.length)];
const fill = (t, c) => t.replaceAll('{username}', c.username || '').replaceAll('{first_name}', c.username || '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function matches(rule, text) {
  const kws = (rule.keywords || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return !kws.length || kws.some(k => (text || '').toLowerCase().includes(k));
}

// Emoji / single words / short tags ("🔥", "playbook", "link pls") are not conversations.
// Longer text or any question is left for a human.
export function isConversation(text) {
  const words = (text || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  return /\?/.test(text) || words.length > 3;
}

export function createBot({ store, env, fetchFn = fetch }) {
  const GRAPH = env.GRAPH_BASE || 'https://graph.instagram.com/v23.0';
  const MIN = +(env.MIN_DELAY ?? 1), MAX = +(env.MAX_DELAY ?? 3);
  const delay = () => (MAX > 0 ? sleep((MIN + Math.random() * (MAX - MIN)) * 1000) : null);
  let tokenCache, meCache;

  // ---------- instagram api ----------
  // The refreshed token is kept in storage, but only while it still belongs to the env token it came from:
  // paste a new IG_ACCESS_TOKEN into the environment and it wins automatically.
  const token = async () => (tokenCache ??= await (async () => {
    const s = await store.getDoc('settings', {});
    return s.token && s.tokenSeed === env.IG_ACCESS_TOKEN ? s.token : env.IG_ACCESS_TOKEN;
  })());
  async function ig(method, url, body) {
    const res = await fetchFn(url.startsWith('http') ? url : `${GRAPH}${url}`, {
      method,
      headers: { Authorization: `Bearer ${await token()}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
    return json;
  }
  async function paged(url, max, stop) {
    const out = [];
    while (url && out.length < max) {
      const j = await ig('GET', url);
      out.push(...(j.data || []));
      if (stop?.(j.data || [])) break;
      url = j.paging?.next;
    }
    return out;
  }
  const getMe = async () => (meCache ??= await ig('GET', '/me?fields=user_id,username,followers_count,media_count'));
  const isLive = async () => !!(await store.getDoc('settings', {})).live;

  // ---------- state ----------
  const getRules = () => store.getDoc('rules', {});
  const getRule = async id => (await getRules())[id];
  const patchRule = (id, f) => store.updateDoc('rules', {}, d => { if (d[id]) Object.assign(d[id], f); return d; });
  const activity = () => store.getDoc('activity', []);
  const logEntry = e => store.updateDoc('activity', [], l => {
    const i = l.findIndex(x => x.id === e.id);
    if (i >= 0) l[i] = { ...l[i], ...e }; else l.unshift({ at: Date.now(), ...e });
    return l.slice(0, 300);
  });

  const resourceText = (rule, c) => (rule.dm_template || '').trim()
    ? fill(rule.dm_template, c).replaceAll('{resource_url}', rule.resource_url)
    : `Here is your ${rule.resource_name || 'resource'} 🎁\n${rule.resource_url}`;

  // true / false / null (unknown)
  async function followsUs(igsid) {
    if (!igsid) return null;
    try { return !!(await ig('GET', `/${igsid}?fields=is_user_follow_business`)).is_user_follow_business; }
    catch (e) { console.error('follow check failed:', e.message); return null; }
  }

  // recipient = {comment_id} (first message = private reply) or {id} (inside the 24h window)
  async function sendDM(recipient, message, live) {
    if (!live) return { recipient_id: recipient.id || null };
    const { user_id } = await getMe();
    return ig('POST', `/${user_id}/messages`, { recipient, message });
  }
  const gateMsg = text => ({ attachment: { type: 'template', payload: { template_type: 'button', text, buttons: [{ type: 'postback', title: FOLLOW_BTN, payload: 'IM_FOLLOWING' }] } } });
  // button template first; if Instagram rejects it, fall back to quick reply, then to plain text
  async function sendGate(recipient, text, live) {
    try { return await sendDM(recipient, gateMsg(text), live); } catch {}
    try { return await sendDM(recipient, { text, quick_replies: [{ content_type: 'text', title: FOLLOW_BTN, payload: 'IM_FOLLOWING' }] }, live); } catch {}
    return sendDM(recipient, { text: `${text}\n\n(Reply "following" once you follow)` }, live);
  }

  // ---------- one comment ----------
  // c = {id, text, username, from_id, timestamp(ms), parent_id}. Returns true if it was acted on.
  async function handleComment(rule, c, { live, known = new Set() }) {
    if (!rule?.enabled || c.parent_id) return false;
    if (c.timestamp && c.timestamp < (rule.start_at || 0)) return false;
    if (!matches(rule, c.text)) { await store.claimOnce(c.id); return false; }
    const base = { id: c.id, media_id: rule.media_id, username: c.username, text: c.text };

    if (rule.resource_url && isConversation(c.text)) {
      if (await store.claimOnce(c.id)) await logEntry({ ...base, status: 'needs_human', note: 'Real comment, not auto-answered' });
      return false;
    }
    if (live) { if (!(await store.claimOnce(c.id))) return false; }   // dry-run never claims: nothing is consumed
    else if (known.has(c.id)) return false;                          // ...but only previews each comment once

    await delay();
    let reply = null, dm = null, status = live ? 'sent' : 'dry_run', lead = null; const errors = [];

    const templates = (rule.reply_templates || '').split('\n').map(s => s.trim()).filter(Boolean);
    if (rule.reply_enabled && templates.length) {
      reply = fill(pick(templates), c);
      try { if (live) await ig('POST', `/${c.id}/replies`, { message: reply }); }
      catch (e) { errors.push('reply: ' + e.message); reply = null; }
    }

    try {
      if (rule.resource_url) {
        const follows = rule.gate_enabled ? await followsUs(c.from_id) : true;
        if (follows === true) {
          dm = resourceText(rule, c);
          await sendDM({ comment_id: c.id }, { text: dm }, live);
        } else {
          const gate = fill((rule.gate_message || '').trim() || DEFAULT_GATE, c);
          dm = `[follow gate] ${gate}`;
          const r = await sendGate({ comment_id: c.id }, gate, live);
          status = live ? 'awaiting_follow' : 'dry_run';
          if (live) lead = { comment_id: c.id, media_id: rule.media_id, username: c.username, igsid: r.recipient_id || c.from_id || null, state: 'awaiting_follow', gate_sent_at: Date.now(), attempts: 0 };
        }
      } else if (rule.dm_enabled && (rule.dm_template || '').trim()) {
        dm = fill(rule.dm_template, c);
        await sendDM({ comment_id: c.id }, { text: dm }, live);
      }
    } catch (e) { errors.push('dm: ' + e.message); dm = null; }

    if (lead) await store.updateDoc('awaiting', {}, d => ({ ...d, [lead.comment_id]: lead }));
    if (errors.length) status = 'error';
    await logEntry({ ...base, reply, dm, status, note: errors.join(' | ') || (live ? null : 'Preview only (live mode is off)') });
    console.log(`${live ? '' : '[dry-run] '}@${c.username}: "${c.text}" -> reply=${reply} dm=${dm} ${errors.join(' ')}`);
    return true;
  }

  // ---------- follow gate: the user tapped the button / wrote to us ----------
  async function recheckLead(lead, live) {
    const rule = await getRule(lead.media_id);
    if (!rule) return;
    let claimed = false;
    await store.updateDoc('awaiting', {}, d => {
      if (d[lead.comment_id]?.state === 'awaiting_follow') { d[lead.comment_id].state = 'checking'; d[lead.comment_id].attempts++; claimed = true; }
      return d;
    });
    if (!claimed) return;
    const c = { username: lead.username };
    const setState = patch => store.updateDoc('awaiting', {}, d => { if (d[lead.comment_id]) Object.assign(d[lead.comment_id], patch); return d; });
    try {
      await delay();
      if (await followsUs(lead.igsid) === true) {
        await sendDM({ id: lead.igsid }, { text: resourceText(rule, c) }, live);
        await store.updateDoc('awaiting', {}, d => { delete d[lead.comment_id]; return d; });
        await logEntry({ id: lead.comment_id, status: 'sent', dm: 'Resource sent after follow check', note: null });
        console.log(`@${lead.username} now follows -> resource sent`);
      } else {
        await sendGate({ id: lead.igsid }, STILL_NOT, live);
        await setState({ state: 'awaiting_follow', gate_sent_at: Date.now() });
        await logEntry({ id: lead.comment_id, note: `Still not following (attempt ${lead.attempts + 1}), button sent again` });
        console.log(`@${lead.username} still not following -> gate re-sent`);
      }
    } catch (e) {
      await setState({ state: 'awaiting_follow' });
      console.error('recheck failed:', e.message);
    }
  }

  // Button taps without a webhook: any new message from the user after our gate message counts.
  async function pollPendingLeads(live, deadline) {
    const { user_id } = await getMe();
    const awaiting = Object.values(await store.getDoc('awaiting', {})).filter(l => l.state === 'awaiting_follow');
    awaiting.sort((a, b) => (a.polled_at || 0) - (b.polled_at || 0));
    for (const lead of awaiting.slice(0, 25)) {
      if (Date.now() > deadline) break;
      if (Date.now() - lead.gate_sent_at > LEAD_TTL) {
        await store.updateDoc('awaiting', {}, d => { delete d[lead.comment_id]; return d; });
        await logEntry({ id: lead.comment_id, status: 'expired', note: 'Never followed within 7 days' });
        continue;
      }
      if (!lead.igsid) continue;
      try {
        const j = await ig('GET', `/me/conversations?platform=instagram&user_id=${lead.igsid}&fields=messages.limit(5){message,from,created_time}`);
        const msgs = j.data?.[0]?.messages?.data || [];
        await store.updateDoc('awaiting', {}, d => { if (d[lead.comment_id]) d[lead.comment_id].polled_at = Date.now(); return d; });
        if (msgs.some(m => m.from?.id !== user_id && Date.parse(m.created_time) > lead.gate_sent_at)) await recheckLead(lead, live);
      } catch (e) { console.error('pending lead poll:', e.message); }
    }
  }

  // ---------- polling ----------
  // Fetches new comments on every enabled post, newest-first, stopping at a per-post watermark.
  async function pollOnce({ budgetMs = 24000 } = {}) {
    const deadline = Date.now() + budgetMs;
    const live = await isLive();
    const { username } = await getMe();
    const known = new Set((await activity()).filter(x => x.username).map(x => x.id));
    const stats = { handled: 0, posts: 0 };

    for (const rule of Object.values(await getRules()).filter(r => r.enabled)) {
      if (Date.now() > deadline) break;
      stats.posts++;
      try {
        const floor = Math.max(rule.start_at || 0, (rule.wm || 0) - 120000);
        const comments = await paged(`/${rule.media_id}/comments?fields=id,text,from,timestamp,replies{from}&limit=50`, 500,
          page => page.length && Date.parse(page[page.length - 1].timestamp) < floor);
        let complete = true, newest = rule.wm || 0;
        for (const c of comments.reverse()) {                       // oldest first
          const ts = Date.parse(c.timestamp);
          const uname = c.from?.username || c.username;
          if (ts < floor || uname === username) continue;
          if (c.replies?.data?.some(r => (r.from?.username || r.username) === username)) { await store.claimOnce(c.id); newest = Math.max(newest, ts); continue; }
          if (Date.now() > deadline) { complete = false; break; }
          if (await handleComment(rule, { ...c, username: uname, from_id: c.from?.id, timestamp: ts }, { live, known })) stats.handled++;
          newest = Math.max(newest, ts);
        }
        if (complete && newest > (rule.wm || 0)) await patchRule(rule.media_id, { wm: newest });
      } catch (e) { console.error(`poll ${rule.media_id}:`, e.message); }
    }
    if (Date.now() < deadline) await pollPendingLeads(live, deadline);
    return stats;
  }

  // ---------- webhook (instant mode) ----------
  async function handleWebhook(body) {
    const live = await isLive();
    const { username } = await getMe();
    const rules = await getRules();
    for (const e of body.entry || []) {
      for (const m of e.messaging || []) {                          // button tap / message from a user
        if (!m.sender?.id || m.sender.id === e.id || m.message?.is_echo || !(m.postback || m.message)) continue;
        const leads = Object.values(await store.getDoc('awaiting', {})).filter(l => l.igsid === m.sender.id && l.state === 'awaiting_follow');
        for (const l of leads) await recheckLead(l, live);
      }
      for (const ch of e.changes || []) {
        if (ch.field !== 'comments') continue;
        const v = ch.value;
        if (v.from?.username === username) continue;
        await handleComment(rules[v.media?.id], { id: v.id, text: v.text, username: v.from?.username, from_id: v.from?.id, parent_id: v.parent_id }, { live });
      }
    }
  }

  // ---------- admin API ----------
  async function listMedia() {
    const media = await paged('/me/media?fields=id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,comments_count&limit=50', 100);
    const rules = await getRules();
    return media.map(m => ({ ...m, rule: rules[m.id] || null }));
  }
  async function saveRule(id, b) {
    let saved;
    await store.updateDoc('rules', {}, d => {
      const prev = d[id];
      const enabled = !!b.enabled;
      saved = {
        media_id: id, enabled, keywords: b.keywords || '', reply_enabled: !!b.reply_enabled, reply_templates: b.reply_templates || '',
        dm_enabled: !!b.dm_enabled, dm_template: b.dm_template || '', resource_name: b.resource_name || '', resource_url: b.resource_url || '',
        gate_enabled: !!b.gate_enabled, gate_message: b.gate_message || '',
        // only answer comments made after (re)enabling, unless told to include the existing ones
        start_at: b.include_existing ? 0 : (prev?.enabled && enabled ? prev.start_at : Date.now()),
        wm: b.include_existing ? 0 : (prev?.enabled && enabled ? prev.wm || 0 : 0),
      };
      d[id] = saved;
      return d;
    });
    return saved;
  }
  const deleteRule = id => store.updateDoc('rules', {}, d => { delete d[id]; return d; });
  const setLive = live => store.updateDoc('settings', {}, s => ({ ...s, live: !!live }));

  // Long-lived tokens last 60 days; refresh every ~20 days and keep the new one in storage.
  async function refreshTokenIfDue() {
    const s = await store.getDoc('settings', {});
    if (s.tokenRefreshedAt && Date.now() - s.tokenRefreshedAt < 20 * 24 * 3600 * 1000) return false;
    const cur = await token();
    const r = await fetchFn(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(cur)}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) { console.error('token refresh failed:', j.error?.message || r.status); return false; }
    await store.updateDoc('settings', {}, x => ({ ...x, token: j.access_token, tokenSeed: env.IG_ACCESS_TOKEN, tokenRefreshedAt: Date.now() }));
    tokenCache = j.access_token;
    return true;
  }

  return {
    pollOnce, handleWebhook, listMedia, saveRule, deleteRule, setLive, refreshTokenIfDue, recheckLead,
    getMe, isLive, activity, getRules, ig,
    awaiting: () => store.getDoc('awaiting', {}),
  };
}
