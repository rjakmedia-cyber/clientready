// /api/crm.js
// clientReady CRM. One record per client (keyed by email), stored privately in Vercel Blob (store: clientready-crm).
//
// Public   POST ?action=intake                 website forms (audit, checkout, onboarding)
//          POST ?action=funnel                 the outbound plan quiz: answers + results, returns a plan token
//          POST ?action=event&r=PLAN           plan page events (viewed results, picked a plan, clicked buy)
//          GET  ?action=plan&r=PLAN            a saved plan, for the share link
//          POST ?action=sample&r=PLAN          AI-written sample email for that plan (cached)
//          GET  ?action=health                 storage check
// Portal   GET  ?action=portal&t=TOKEN         a client's own view
//          POST ?action=request|decide|todo|meeting&t=TOKEN
//          GET  ?action=file&t=TOKEN&f=FILE     download a file shared with them
// Admin    header x-admin-key = ADMIN_KEY (same key as the leads dashboard)
//          GET  ?action=list | get&id= | file&id=&f=
//          POST ?action=create | update | upload

const C = require('../lib/crm-core.js');
const { put, del, STAGES, PLANS, INCL, clean, cleanObj, cleanDeep, int, bool, url, date, datetime, now, today, sid, newToken, idFor, EMAIL_RE, TOKEN_RE } = C;
const dns = require('dns').promises;
const net = require('net');

const REQUEST_TYPES = ['Question', 'Change who we target', 'Change the emails', 'Change my calendar or meeting taker', 'Upgrade or change plan', 'Pause', 'Cancel', 'Billing', 'Other'];
const KINDS = ['Target list', 'Sample emails', 'Sending setup', 'Weekly report', 'Monthly report', 'Strategy notes', 'Other'];
const EVENT_TYPES = ['viewed_results', 'selected_plan', 'checkout', 'shared', 'sample_viewed'];

const SCHEMA = {
  tasks:        { title: ['s', 200, true], due: ['date'], done: ['bool'], visible: ['bool'], group: ['s', 40] },
  todos:        { title: ['s', 200, true], detail: ['s', 1000], done: ['bool'] },
  deliverables: { title: ['s', 200, true], kind: ['enum', KINDS], text: ['s', 20000], link: ['url'], fileId: ['s', 40], needsApproval: ['bool'], status: ['enum', ['draft', 'shared', 'approved', 'changes']] },
  meetings:     { when: ['datetime', 0, true], prospect: ['s', 200, true], company: ['s', 200], title: ['s', 200], email: ['s', 200], phone: ['s', 60], link: ['url'], notes: ['s', 3000], status: ['enum', ['booked', 'showed', 'noshow', 'rescheduled', 'cancelled']] },
  updates:      { text: ['s', 3000, true] },
  requests:     { reply: ['s', 2000], status: ['enum', ['open', 'done']] }
};
const LIMITS = { tasks: 200, todos: 100, deliverables: 200, meetings: 2000, updates: 300, requests: 300 };
function sanitize(coll, item, partial) {
  const rules = SCHEMA[coll], out = {};
  if (!rules || !item || typeof item !== 'object') return null;
  for (const k of Object.keys(rules)) {
    if (!(k in item)) { if (!partial && rules[k][2]) return null; continue; }
    const [t, a] = rules[k], v = item[k];
    let val;
    if (t === 's') val = clean(v, a);
    else if (t === 'date') val = date(v);
    else if (t === 'datetime') val = datetime(v);
    else if (t === 'bool') val = bool(v);
    else if (t === 'url') val = url(v);
    else if (t === 'enum') val = a.indexOf(v) >= 0 ? v : a[0];
    if (rules[k][2] && !val) return null;
    out[k] = val;
  }
  return out;
}
const SETTABLE = {
  name: ['s', 300], company: ['s', 300], website: ['s', 300], phone: ['s', 60], notes: ['s', 20000],
  'billing.startDate': ['date'], 'billing.status': ['enum', ['', 'current', 'overdue', 'paused', 'ended']],
  'billing.stripeCustomer': ['url'], 'billing.paymentLink': ['url'],
  'delivery.domains': ['s', 2000], 'delivery.inboxes': ['s', 40], 'delivery.warmupStart': ['date'], 'delivery.sendStart': ['date'],
  'delivery.toolLink': ['url'], 'delivery.listLink': ['url'], 'delivery.calendarLink': ['url'], 'delivery.meetingTaker': ['s', 300]
};

function isAdmin(req) {
  const crypto = require('crypto');
  const k = process.env.ADMIN_KEY || '';
  const p = String(req.headers['x-admin-key'] || '');
  if (!k || !p) return false;
  const a = Buffer.from(k), b = Buffer.from(p);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function summary(c) {
  const t = today(), soon = C.addDays(t, 2), wk = C.addDays(t, 7), d = C.dates(c), f = c.funnel;
  return {
    id: c.id, email: c.email, name: c.name, company: c.company, website: c.website, plan: c.plan,
    stage: c.stage, stageAt: c.stageAt, createdAt: c.createdAt, updatedAt: c.updatedAt,
    startDate: c.billing.startDate, billingStatus: c.billing.status, minimumEnds: d ? d.minimumEnds : '',
    target: C.targetFor(c),
    openRequests: c.requests.filter(q => q.status === 'open').length,
    tasksDue: c.tasks.filter(x => !x.done && x.due && x.due <= soon).map(x => ({ id: x.id, title: x.title, due: x.due })).slice(0, 8),
    tasksOpen: c.tasks.filter(x => !x.done).length, tasksTotal: c.tasks.length,
    changes: c.deliverables.filter(x => x.status === 'changes').map(x => x.title),
    awaiting: c.deliverables.filter(x => x.status === 'shared' && x.needsApproval).length,
    meetingsSoon: c.meetings.filter(m => m.status === 'booked' && m.when.slice(0, 10) >= t && m.when.slice(0, 10) <= wk).length,
    flagged: c.meetings.filter(m => m.outcome === 'notfit' && !m.reviewed).length,
    lastWeek: c.weeks.length ? c.weeks[0].week : '',
    monthShown: C.monthShown(c, t.slice(0, 7)),
    quiz: f ? { at: f.at, recommended: (f.results || {}).recommended || '', fit: (f.results || {}).fit || '', lastEvent: (f.events || [])[0] || null } : null
  };
}
function portalView(c) {
  const p = PLANS[c.plan];
  const files = {};
  c.files.forEach(f => { files[f.id] = { id: f.id, name: f.name, size: f.size }; });
  return {
    name: c.name, company: c.company, email: c.email, website: c.website,
    plan: p ? Object.assign({ key: c.plan, incl: INCL[c.plan] }, p) : null,
    target: C.targetFor(c),
    stage: c.stage, stageAt: c.stageAt, dates: C.dates(c),
    calendarLink: c.delivery.calendarLink, meetingTaker: c.delivery.meetingTaker,
    tasks: c.tasks.filter(t => t.visible).map(t => ({ title: t.title, due: t.due, done: t.done, group: t.group })),
    todos: c.todos.map(t => ({ id: t.id, title: t.title, detail: t.detail, done: t.done })),
    deliverables: c.deliverables.filter(x => x.status !== 'draft').map(x => ({ id: x.id, title: x.title, kind: x.kind, text: x.text, link: x.link,
      file: x.fileId ? files[x.fileId] || null : null, needsApproval: x.needsApproval, status: x.status, clientNote: x.clientNote || '', at: x.sharedAt || x.at, decidedAt: x.decidedAt || '' })),
    meetings: c.meetings.map(m => ({ id: m.id, when: m.when, prospect: m.prospect, company: m.company, title: m.title, email: m.email, phone: m.phone,
      link: m.link, notes: m.notes, status: m.status, outcome: m.outcome || '', clientNote: m.clientNote || '' })),
    weeks: c.weeks, updates: c.updates,
    requests: c.requests.map(q => ({ id: q.id, at: q.at, type: q.type, message: q.message, status: q.status, reply: q.reply || '', repliedAt: q.repliedAt || '' })),
    onboarding: c.onboarding, requestTypes: REQUEST_TYPES
  };
}
const targetFromResults = C.targetFromResults;

async function sendFile(res, path, meta) {
  const r = await C.readBlob(path);
  if (!r) return res.status(404).json({ error: 'File not found' });
  const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
  res.setHeader('Content-Type', meta.type || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="' + String(meta.name).replace(/[^\w.\- ]+/g, '_') + '"');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200);
  return res.end(buf);
}

// ---------- website reader for the AI sample (blocks private and internal addresses) ----------
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  return s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80') || s.startsWith('::ffff:');
}
function getPinned(u, address, family) {
  return new Promise(resolve => {
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, servername: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET', timeout: 4500,
      headers: { 'User-Agent': 'clientReady-plan-builder/1.0', 'Accept': 'text/html' },
      lookup: (host, opts, cb) => (opts && opts.all) ? cb(null, [{ address, family }]) : cb(null, address, family)
    }, res => {
      const out = { status: res.statusCode, location: res.headers.location || '', type: res.headers['content-type'] || '', body: '' };
      if (res.statusCode >= 300 && res.statusCode < 400) { res.resume(); return resolve(out); }
      const parts = []; let got = 0;
      res.on('data', d => { got += d.length; if (got <= 300000) parts.push(d); else res.destroy(); });
      res.on('end', () => { out.body = Buffer.concat(parts).toString('utf8'); resolve(out); });
      res.on('close', () => { out.body = out.body || Buffer.concat(parts).toString('utf8'); resolve(out); });
      res.on('error', () => resolve(out));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}
async function safeFetchText(raw) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch (e) { return ''; }
  for (let hop = 0; hop < 3; hop++) {
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return '';
    if (u.port && u.port !== '80' && u.port !== '443') return '';
    const host = u.hostname;
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return '';
    let addrs = [];
    try { addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true }); } catch (e) { return ''; }
    if (!addrs.length || addrs.some(a => privateIp(a.address))) return '';
    const r = await getPinned(u, addrs[0].address, addrs[0].family);
    if (!r) return '';
    if (r.status >= 300 && r.status < 400 && r.location) { try { u = new URL(r.location, u); } catch (e) { return ''; } continue; }
    if (r.status !== 200 || !/html/i.test(r.type)) return '';
    return r.body;
  }
  return '';
}
function siteSummary(html) {
  if (!html) return '';
  const pick = re => { const m = html.match(re); return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''; };
  const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const desc = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) || pick(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const h1 = pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 1500);
  return ['Title: ' + title, 'Description: ' + desc, 'Headline: ' + h1, 'Page text: ' + body].join('\n').slice(0, 2200);
}

// ---------- AI sample email ----------
const MODELS = ['claude-sonnet-5-5', 'claude-sonnet-4-5', 'claude-3-5-sonnet-latest'];
async function aiSample(snap) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const a = snap.answers || {}, r = snap.results || {};
  let site = '';
  try { site = siteSummary(await safeFetchText(snap.website || a.website || '')); } catch (e) { site = ''; }
  const brief = {
    company: snap.company, website: snap.website || a.website, offer: a.offer, bestResult: a.proof,
    buyerTitles: a.titlesLabel, companySizes: a.sizesLabel, industries: a.industriesLabel, regions: a.regionsLabel,
    buyingTriggers: a.triggersLabel, dealValue: a.dealValue
  };
  const system = 'You write B2B cold emails for clientReady, an outbound agency. You write like a sharp business owner talking to a peer: plain words, short sentences, specific, never salesy. Hard rules: never use em dashes or en dashes; no exclamation marks; no buzzwords like synergy, revolutionize, leverage, unlock, game-changer; body under 90 words; one soft question as the call to action; never invent results, client names or numbers that are not in the brief; if the brief has no proof, do not claim any. Return only JSON.';
  const user = 'Write one sample first-touch cold email that this company could send to one of its ideal buyers. Invent one realistic but clearly illustrative prospect (first name, title, company type and city) that matches the buyer titles, sizes, industries and regions, and pick one buying trigger from the list as the reason for reaching out now. The first line must reference that trigger in a specific, believable way.\n\nBRIEF (from the company\'s quiz answers):\n' + JSON.stringify(brief) + '\n\nWEBSITE TEXT:\n' + (site || '(could not read the website)') +
    '\n\nReturn JSON with keys: subject (under 7 words, lowercase is fine), body (the email, with line breaks as \\n, signed with the first name of the sender as {{your name}}), prospect {name, title, company, city}, trigger (the trigger used, one short phrase), angles (array of 3 short follow-up angles, each under 14 words, that later emails in the sequence could use), personalized (one sentence on what was personalized and why).';
  for (const model of MODELS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 900, system, messages: [{ role: 'user', content: user }] })
      });
      clearTimeout(timer);
      const j = await resp.json();
      if (!resp.ok) { console.error('AI sample failed', model, resp.status, (j.error && j.error.type) || ''); if (resp.status === 404 || /model/i.test(JSON.stringify(j.error || ''))) continue; return null; }
      const text = (j.content || []).map(x => x.text || '').join('');
      const m = text.match(/\{[\s\S]*\}/);
      if (!m) return null;
      const out = JSON.parse(m[0]);
      const strip = s => clean(s, 2000).replace(/[—–]/g, ',');
      return {
        subject: strip(out.subject), body: strip(out.body),
        prospect: { name: clean((out.prospect || {}).name, 80), title: clean((out.prospect || {}).title, 80), company: clean((out.prospect || {}).company, 120), city: clean((out.prospect || {}).city, 80) },
        trigger: strip(out.trigger), angles: (Array.isArray(out.angles) ? out.angles : []).slice(0, 3).map(strip), personalized: strip(out.personalized),
        model, site: !!site, at: now()
      };
    } catch (e) { clearTimeout(timer); console.error('AI sample error', model, e && e.name); continue; }
  }
  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const action = String((req.query && req.query.action) || '');
  if (!C.configured()) return res.status(503).json({ error: 'CRM storage not connected' });

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  b = b || {};

  try {
    if (action === 'health') {
      if (C.limited(req, 10, 'health')) return res.status(429).json({ error: 'Too many requests' });
      const at = now();
      await C.writeJSON('crm/health.json', { at });
      const back = await C.readJSON('crm/health.json');
      return res.status(200).json({ ok: !!back && back.at === at });
    }

    // ---------- website forms ----------
    if (action === 'intake') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      if (C.limited(req, 40, 'intake')) return res.status(429).json({ error: 'Too many requests' });
      const email = clean(b.email, 200).toLowerCase();
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Valid email required' });
      const type = clean(b.type, 20);
      if (['audit', 'checkout', 'onboarding'].indexOf(type) < 0) return res.status(400).json({ error: 'Unknown form type' });
      const { c, isNew } = await C.loadOrCreate(email);
      const data = Object.assign({ at: now() }, cleanObj(b.data));
      if (type === 'audit') {
        C.fill(c, b, false);
        c.audit = data;
        C.log(c, 'Completed the audit' + (data.Verdict ? ': ' + data.Verdict : ''));
      } else if (type === 'checkout') {
        C.fill(c, b, false);
        if (PLANS[b.plan] && STAGES.indexOf(c.stage) < STAGES.indexOf('paid')) c.plan = b.plan;
        data.live = b.live ? 'yes' : 'no';
        c.checkout = data;
        C.advance(c, b.live ? 'checkout' : 'reserved');
        C.log(c, (b.live ? 'Went to Stripe checkout for ' : 'Reserved a spot on ') + ((PLANS[c.plan] || {}).name || 'a plan'));
      } else {
        const paidPlan = c.payment && c.payment.confirmed && PLANS[c.plan];
        C.fill(c, Object.assign({}, b, paidPlan ? { plan: '' } : {}), false);
        if (!paidPlan && PLANS[b.plan] && c.funnel) { const t2 = targetFromResults(c.funnel.results, b.plan); if (t2) c.target = t2; }
        c.onboarding = data;
        const session = clean(b.session, 200);
        if (session && !(c.payment && c.payment.confirmed)) c.payment = Object.assign({}, c.payment || {}, { at: now(), session, note: 'Came back from Stripe checkout. Confirm the payment in Stripe.' });
        C.advance(c, 'onboarding');
        if (!c.billing.startDate) c.billing.startDate = today();
        if (!c.billing.status && c.payment && c.payment.confirmed) c.billing.status = 'current';
        C.log(c, 'Sent the onboarding form');
        C.autoTemplate(c);
      }
      if (isNew) C.log(c, 'New contact from the website');
      await C.save(c);
      return res.status(200).json({ ok: true });
    }

    // ---------- the outbound plan quiz ----------
    if (action === 'funnel') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      if (C.limited(req, 20, 'funnel')) return res.status(429).json({ error: 'Too many requests' });
      const email = clean(b.email, 200).toLowerCase();
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Valid email required' });
      const answers = cleanDeep(b.answers) || {};
      const results = cleanDeep(b.results) || {};
      const { c, isNew } = await C.loadOrCreate(email);
      const early = STAGES.indexOf(c.stage) < STAGES.indexOf('paid');
      C.fill(c, { name: b.name, company: b.company, website: b.website || answers.website, phone: b.phone }, false);
      const rec = PLANS[results.recommended] ? results.recommended : '';
      if (early && rec) { c.plan = rec; c.target = targetFromResults(results, rec); }
      const token = newToken();
      const snap = { at: now(), clientId: c.id, name: clean(b.name, 200), company: clean(b.company, 200), website: clean(b.website || answers.website, 300), answers, results, sample: null };
      await C.writeJSON('crm/p/' + token + '.json', snap);
      const prev = c.funnel || {};
      c.funnel = { at: now(), token, answers, results, events: [], count: (prev.count || 0) + 1, sample: prev.sample || null };
      const need = results.need || {}, emails = need.emails || {};
      if (isNew) C.log(c, 'New contact from the website');
      C.log(c, 'Finished the outbound plan quiz' + (rec ? ': recommended ' + PLANS[rec].name : '') + (need.deals ? ', goal ' + Math.round(need.deals * 10) / 10 + ' new clients a month' : '') + (emails.exp ? ', needs about ' + Math.round(emails.exp).toLocaleString('en-US') + ' emails a month' : ''));
      await C.save(c);
      return res.status(200).json({ ok: true, token, ref: c.id });
    }

    if (action === 'plan' || action === 'event' || action === 'sample') {
      const r = clean(req.query.r || b.r, 60);
      if (!TOKEN_RE.test(r)) return res.status(404).json({ error: 'Plan not found' });
      const snap = await C.readJSON('crm/p/' + r + '.json');
      if (!snap) return res.status(404).json({ error: 'Plan not found' });
      if (action === 'plan') {
        return res.status(200).json({ at: snap.at, name: snap.name, company: snap.company, website: snap.website, answers: snap.answers, results: snap.results, sample: snap.sample, ref: snap.clientId });
      }
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      if (action === 'sample') {
        if (snap.sample) return res.status(200).json({ sample: snap.sample });
        if (C.limited(req, 6, 'sample')) return res.status(429).json({ error: 'Too many requests' });
        const owner = await C.load(snap.clientId);
        const day = today();
        if (owner && owner.funnel) {
          const used = owner.funnel.samplesDay === day ? (owner.funnel.samplesUsed || 0) : 0;
          if (used >= 3) return res.status(200).json({ sample: null, capped: true });
          owner.funnel.samplesDay = day; owner.funnel.samplesUsed = used + 1;
          await C.save(owner);
        }
        const meterPath = 'crm/meta/ai-' + day + '.json';
        const meter = (await C.readJSON(meterPath)) || { n: 0 };
        if (meter.n >= 300) return res.status(200).json({ sample: null, capped: true });
        await C.writeJSON(meterPath, { n: meter.n + 1 });
        const sample = await aiSample(snap);
        if (!sample) return res.status(200).json({ sample: null });
        snap.sample = sample;
        await C.writeJSON('crm/p/' + r + '.json', snap);
        const c = await C.load(snap.clientId);
        if (c && c.funnel && c.funnel.token === r) { c.funnel.sample = sample; C.log(c, 'AI sample email written for their plan'); await C.save(c); }
        return res.status(200).json({ sample });
      }
      // event
      if (C.limited(req, 60, 'event')) return res.status(429).json({ error: 'Too many requests' });
      const type = EVENT_TYPES.indexOf(b.type) >= 0 ? b.type : '';
      if (!type) return res.status(400).json({ error: 'Unknown event' });
      const c = await C.load(snap.clientId);
      if (!c) return res.status(404).json({ error: 'Plan not found' });
      const plan = PLANS[b.plan] ? b.plan : '';
      if (c.funnel && c.funnel.token === r) {
        c.funnel.events = [{ at: now(), type, plan }].concat(c.funnel.events || []).slice(0, 60);
      }
      const early = STAGES.indexOf(c.stage) < STAGES.indexOf('paid');
      if (type === 'checkout') {
        if (early && plan) { c.plan = plan; c.target = targetFromResults(snap.results, plan) || c.target; }
        C.advance(c, 'checkout');
        C.log(c, 'Clicked Start on the ' + (plan ? PLANS[plan].name + ' plan ($' + PLANS[plan].price.toLocaleString('en-US') + '/mo)' : 'plan') + ' and went to Stripe');
      } else if (type === 'selected_plan' && plan) {
        C.log(c, 'Looked at the ' + PLANS[plan].name + ' plan');
      } else if (type === 'shared') {
        C.log(c, 'Copied the share link to their plan');
      }
      await C.save(c);
      return res.status(200).json({ ok: true });
    }

    // ---------- client portal (private link) ----------
    if (['portal', 'request', 'decide', 'todo', 'meeting'].indexOf(action) >= 0 || (action === 'file' && req.query.t)) {
      const t = clean(req.query.t, 60);
      if (!TOKEN_RE.test(t)) return res.status(404).json({ error: 'Portal not found' });
      const link = await C.readJSON('crm/t/' + t + '.json');
      const c = link && await C.load(link.id);
      if (!c) return res.status(404).json({ error: 'Portal not found' });
      if (action === 'portal') return res.status(200).json(portalView(c));
      if (action === 'file') {
        const fid = clean(req.query.f, 40);
        const shared = c.deliverables.some(x => x.status !== 'draft' && x.fileId === fid);
        const f = c.files.find(x => x.id === fid);
        if (!f || !shared) return res.status(404).json({ error: 'File not found' });
        return sendFile(res, 'crm/f/' + c.id + '/' + f.id, f);
      }
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      if (C.limited(req, 60, 'portal')) return res.status(429).json({ error: 'Too many requests' });
      if (action === 'request') {
        const type = REQUEST_TYPES.indexOf(b.type) >= 0 ? b.type : 'Other';
        const message = clean(b.message, 2000);
        if (!message) return res.status(400).json({ error: 'Please write a message' });
        c.requests.unshift({ id: sid('r'), at: now(), type, message, status: 'open', reply: '' });
        c.requests = c.requests.slice(0, LIMITS.requests);
        C.log(c, 'Client message: ' + type);
      } else if (action === 'decide') {
        const x = c.deliverables.find(d => d.id === b.id && d.status !== 'draft');
        if (!x) return res.status(404).json({ error: 'Not found' });
        const decision = b.decision === 'approved' ? 'approved' : 'changes';
        const note = clean(b.note, 2000);
        if (decision === 'changes' && !note) return res.status(400).json({ error: 'Tell us what to change' });
        x.status = decision; x.clientNote = note; x.decidedAt = now();
        C.log(c, (decision === 'approved' ? 'Client approved: ' : 'Client asked for changes: ') + x.title);
      } else if (action === 'todo') {
        const x = c.todos.find(d => d.id === b.id);
        if (!x) return res.status(404).json({ error: 'Not found' });
        x.done = bool(b.done); x.doneAt = x.done ? now() : '';
        C.log(c, 'Client ' + (x.done ? 'finished: ' : 'reopened: ') + x.title);
      } else if (action === 'meeting') {
        const m = c.meetings.find(d => d.id === b.id);
        if (!m) return res.status(404).json({ error: 'Not found' });
        const o = ['showed', 'noshow', 'notfit', 'won', ''].indexOf(b.outcome) >= 0 ? b.outcome : '';
        m.outcome = o; m.clientNote = clean(b.note, 1000); m.outcomeAt = now(); m.reviewed = false;
        if (o === 'showed' || o === 'won') m.status = 'showed';
        if (o === 'noshow') m.status = 'noshow';
        C.log(c, 'Client marked meeting with ' + m.prospect + ': ' + (o || 'cleared'));
      }
      await C.save(c);
      return res.status(200).json(portalView(c));
    }

    // ---------- admin ----------
    if (!isAdmin(req)) return res.status(403).json({ error: 'Wrong admin key' });
    const ref = { stages: STAGES, plans: PLANS, requestTypes: REQUEST_TYPES, kinds: KINDS };

    if (action === 'list') {
      const all = await C.loadAll();
      if (req.query.full === '1') return res.status(200).json(Object.assign({ clients: all }, ref));
      return res.status(200).json(Object.assign({ clients: all.map(summary) }, ref));
    }
    if (action === 'get') {
      const c = await C.load(clean(req.query.id, 60));
      if (!c) return res.status(404).json({ error: 'Not found' });
      return res.status(200).json(Object.assign({ client: c, dates: C.dates(c), target: C.targetFor(c) }, ref));
    }
    if (action === 'file') {
      const c = await C.load(clean(req.query.id, 60));
      const f = c && c.files.find(x => x.id === clean(req.query.f, 40));
      if (!f) return res.status(404).json({ error: 'File not found' });
      return sendFile(res, 'crm/f/' + c.id + '/' + f.id, f);
    }
    if (action === 'create') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const email = clean(b.email, 200).toLowerCase();
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Valid email required' });
      const existing = await C.load(idFor(email));
      if (existing) return res.status(409).json({ error: 'Already in the CRM', id: existing.id });
      const c = C.blank(email);
      C.fill(c, b, true);
      if (STAGES.indexOf(b.stage) >= 0) c.stage = b.stage;
      C.log(c, 'Added by hand');
      await C.save(c);
      return res.status(200).json(Object.assign({ client: c, dates: C.dates(c), target: C.targetFor(c) }, ref));
    }
    if (action === 'upload') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const c = await C.load(clean(b.id, 60));
      if (!c) return res.status(404).json({ error: 'Not found' });
      const name = clean(b.name, 200) || 'file';
      const buf = Buffer.from(String(b.data || ''), 'base64');
      if (!buf.length) return res.status(400).json({ error: 'Empty file' });
      if (buf.length > 3 * 1024 * 1024) return res.status(413).json({ error: 'Files can be up to 3 MB' });
      const f = { id: sid('f'), name, size: buf.length, type: clean(b.type, 100) || 'application/octet-stream', at: now() };
      await put('crm/f/' + c.id + '/' + f.id, buf, { access: 'private', addRandomSuffix: false, contentType: f.type });
      c.files.unshift(f);
      C.log(c, 'Uploaded file ' + name);
      await C.save(c);
      return res.status(200).json(Object.assign({ client: c, dates: C.dates(c), target: C.targetFor(c), file: f }, ref));
    }
    if (action === 'update') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const c = await C.load(clean(b.id, 60));
      if (!c) return res.status(404).json({ error: 'Not found' });
      const ops = Array.isArray(b.ops) ? b.ops.slice(0, 50) : [];
      for (const o of ops) {
        if (o.op === 'stage') {
          if (STAGES.indexOf(o.value) < 0) return res.status(400).json({ error: 'Unknown stage' });
          if (o.value !== c.stage) { c.stage = o.value; c.stageAt = now(); C.log(c, 'Stage set to ' + o.value); }
          if ((o.value === 'onboarding' || o.value === 'building') && !c.billing.startDate) c.billing.startDate = today();
          C.autoTemplate(c);
        } else if (o.op === 'plan') {
          if (o.value === '' || PLANS[o.value]) {
            c.plan = o.value;
            const fromQuiz = c.funnel && targetFromResults(c.funnel.results, o.value);
            if (fromQuiz) c.target = fromQuiz;
            C.log(c, 'Plan set to ' + (o.value || 'none'));
          }
        } else if (o.op === 'target') {
          if (PLANS[c.plan]) { c.target = { plan: c.plan, lo: int(o.lo), exp: int(o.exp), hi: int(o.hi), source: 'set by hand' }; C.log(c, 'Monthly target set to about ' + int(o.exp) + ' shown meetings'); }
        } else if (o.op === 'set') {
          const rule = SETTABLE[o.field];
          if (!rule) continue;
          let v = o.value;
          if (rule[0] === 's') v = clean(v, rule[1]); else if (rule[0] === 'date') v = date(v); else if (rule[0] === 'url') v = url(v);
          else if (rule[0] === 'enum') v = rule[1].indexOf(v) >= 0 ? v : '';
          const parts = o.field.split('.');
          if (parts.length === 2) c[parts[0]][parts[1]] = v; else c[o.field] = v;
        } else if (o.op === 'add' && SCHEMA[o.coll] && o.coll !== 'requests') {
          const item = sanitize(o.coll, o.item, false);
          if (!item) return res.status(400).json({ error: 'Missing required fields for ' + o.coll });
          item.id = sid(o.coll.charAt(0)); item.at = now();
          if (o.coll === 'deliverables') { item.status = item.status || 'draft'; item.kind = item.kind || 'Other'; }
          if (o.coll === 'tasks' || o.coll === 'todos') item.done = !!item.done;
          if (o.coll === 'deliverables' && item.status !== 'draft') item.sharedAt = now();
          if (o.coll === 'meetings' && !item.status) item.status = 'booked';
          c[o.coll].unshift(item);
          c[o.coll] = c[o.coll].slice(0, LIMITS[o.coll]);
          if (o.coll === 'tasks') c.tasks.sort((x, y) => (x.due || '9') < (y.due || '9') ? -1 : 1);
          C.log(c, 'Added to ' + o.coll + ': ' + (item.title || item.prospect || (item.text || '').slice(0, 60)));
        } else if (o.op === 'edit' && SCHEMA[o.coll]) {
          const x = c[o.coll].find(i => i.id === o.id);
          if (!x) continue;
          const patch = sanitize(o.coll, o.item, true) || {};
          if (o.coll === 'deliverables' && patch.status && patch.status !== x.status) {
            if (patch.status === 'shared') { x.sharedAt = now(); x.decidedAt = ''; }
            C.log(c, 'Deliverable "' + x.title + '" set to ' + patch.status);
          }
          if (o.coll === 'tasks' && 'done' in patch && patch.done !== x.done) { x.doneAt = patch.done ? now() : ''; C.log(c, (patch.done ? 'Done: ' : 'Reopened: ') + x.title); }
          if (o.coll === 'requests' && 'reply' in patch && patch.reply !== x.reply) x.repliedAt = now();
          if (o.coll === 'meetings' && o.reviewed) x.reviewed = true;
          Object.assign(x, patch);
          if (o.coll === 'tasks') c.tasks.sort((p, q) => (p.due || '9') < (q.due || '9') ? -1 : 1);
        } else if (o.op === 'remove' && (SCHEMA[o.coll] || o.coll === 'files')) {
          const before = c[o.coll].length;
          const gone = c[o.coll].find(i => i.id === o.id);
          c[o.coll] = c[o.coll].filter(i => i.id !== o.id);
          if (o.coll === 'files' && gone) {
            try { await del('crm/f/' + c.id + '/' + gone.id); } catch (e) { /* file may already be gone */ }
            c.deliverables.forEach(d => { if (d.fileId === gone.id) d.fileId = ''; });
          }
          if (c[o.coll].length < before) C.log(c, 'Removed from ' + o.coll);
        } else if (o.op === 'week') {
          const w = o.item || {};
          const week = date(w.week) || today();
          c.weeks = c.weeks.filter(x => x.week !== week);
          c.weeks.push({ week, sent: int(w.sent), replies: int(w.replies), interested: int(w.interested), booked: int(w.booked), showed: int(w.showed) });
          c.weeks.sort((x, y) => (x.week < y.week ? 1 : -1));
          c.weeks = c.weeks.slice(0, 260);
          C.log(c, 'Weekly numbers saved for ' + week);
        } else if (o.op === 'removeWeek') {
          c.weeks = c.weeks.filter(x => x.week !== o.week);
        } else if (o.op === 'template') {
          C.applyTemplate(c);
        } else if (o.op === 'newToken') {
          const old = c.token; c.token = newToken();
          await C.writeJSON('crm/t/' + c.token + '.json', { id: c.id });
          try { await del('crm/t/' + old + '.json'); } catch (e) { /* ignore */ }
          C.log(c, 'Portal link replaced (old link stops working)');
        }
      }
      await C.save(c);
      return res.status(200).json(Object.assign({ client: c, dates: C.dates(c), target: C.targetFor(c) }, ref));
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('CRM error:', e && e.message);
    return res.status(500).json({ error: 'Server error' });
  }
};
