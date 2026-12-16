// lib/crm-core.js
// Shared storage and record logic for the clientReady CRM (used by api/crm.js and api/stripe-webhook.js).
// Records live privately in Vercel Blob (store: clientready-crm).

const { put, get, list, del } = require('@vercel/blob');
const crypto = require('crypto');

// ---------- storage ----------
const configured = () => !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
async function readBlob(path) {
  try {
    const r = await get(path, { access: 'private', useCache: false });
    if (!r || r.statusCode !== 200 || !r.stream) return null;
    return r;
  } catch (e) {
    if (e && /not\s*found/i.test(e.name + ' ' + e.message)) return null;
    throw e;
  }
}
async function readJSON(path) {
  const r = await readBlob(path);
  return r ? JSON.parse(await new Response(r.stream).text()) : null;
}
function writeJSON(path, obj) {
  return put(path, JSON.stringify(obj), { access: 'private', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json', cacheControlMaxAge: 60 });
}

// ---------- reference data ----------
const STAGES = ['lead', 'reserved', 'checkout', 'paid', 'onboarding', 'building', 'warmup', 'live', 'fullspeed', 'paused', 'cancelled'];
const ACTIVE = ['paid', 'onboarding', 'building', 'warmup', 'live', 'fullspeed'];
// lo / exp / hi = shown meetings a month at full speed for an average target market (conservative / expected / strong).
const PLANS = {
  launch:   { name: 'Launch',   emails: 5000,  price: 1097, lo: 2,  exp: 4,  hi: 12, reach: 1750,  inboxes: 12 },
  growth:   { name: 'Growth',   emails: 10000, price: 1977, lo: 4,  exp: 8,  hi: 24, reach: 3500,  inboxes: 24 },
  scale:    { name: 'Scale',    emails: 20000, price: 3297, lo: 8,  exp: 16, hi: 48, reach: 7000,  inboxes: 45 },
  dominate: { name: 'Dominate', emails: 40000, price: 5497, lo: 16, exp: 32, hi: 96, reach: 14000, inboxes: 90 }
};
const PAYMENT_LINKS = {
  plink_1UV2x04v186qXF30Al5DeHSI: 'launch',
  plink_1UV2xA4v186qXF30hBEBjjKs: 'growth',
  plink_1UV2xF4v186qXF30snswfCBR: 'scale',
  plink_1UV2xK4v186qXF30wPoRALWV: 'dominate'
};
const PRICE_TO_PLAN = { 109700: 'launch', 197700: 'growth', 329700: 'scale', 549700: 'dominate' };
const INCL = {
  launch: ['Find ~1,750 verified decision makers a month who match your ideal client', 'AI researches every one and writes each a personal email', 'Send 5,000 emails a month from your own warmed sending network, never your main domain', 'Answer interested replies and book meetings on your calendar', 'Weekly numbers in your client portal'],
  growth: ['Find ~3,500 verified decision makers a month who match your ideal client', 'AI researches every one and writes each a personal email', 'Send 10,000 emails a month from a warmed network, with A/B testing', 'Book meetings and send show-up reminders before each call', 'Weekly numbers plus a monthly strategy review'],
  scale: ['Find ~7,000 verified decision makers a month who match your ideal client', 'AI researches every one and writes each a personal email', 'Send 20,000 emails a month from a warmed network, plus LinkedIn follow-up', 'Book meetings, send reminders and your intro video', 'Client intake when they say yes, and a strategy review every 2 weeks'],
  dominate: ['Find ~14,000 verified decision makers a month across two offers or markets', 'AI researches every one and writes each a personal email', 'Send 40,000 emails a month from a warmed network, plus LinkedIn follow-up', 'Book meetings, send reminders, your intro video and client intake', 'Weekly strategy review with the founder and priority support']
};

// ---------- helpers ----------
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const idFor = email => 'c_' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 24);
const newToken = () => crypto.randomBytes(18).toString('base64url');
const sid = p => p + '_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,40}$/;

function clean(v, max) {
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, max || 2000);
}
function cleanObj(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  Object.keys(o).slice(0, 60).forEach(k => {
    const key = clean(k, 80);
    if (!key || key.charAt(0) === '_') return;
    const v = o[k];
    out[key] = Array.isArray(v) ? v.map(x => clean(x, 500)).join(', ') : clean(v, 4000);
  });
  return out;
}
// Deep-clean a JSON value: limited depth, keys, array length and string length.
function cleanDeep(v, depth) {
  depth = depth || 0;
  if (depth > 5) return null;
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return isFinite(v) ? Math.round(v * 10000) / 10000 : null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.slice(0, 2000);
  if (Array.isArray(v)) return v.slice(0, 40).map(x => cleanDeep(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    Object.keys(v).slice(0, 80).forEach(k => { if (/^[A-Za-z0-9_]{1,40}$/.test(k)) out[k] = cleanDeep(v[k], depth + 1); });
    return out;
  }
  return null;
}
const int = v => { const n = parseInt(v, 10); return isFinite(n) && n >= 0 ? Math.min(n, 10000000) : 0; };
const bool = v => v === true || v === 'true' || v === 'on' || v === 1 || v === '1';
const url = v => { const s = clean(v, 1000); return /^https?:\/\/[^\s"'<>]+$/i.test(s) ? s : ''; };
const date = v => (DATE_RE.test(String(v || '')) ? String(v) : '');
const datetime = v => { const s = clean(v, 40); return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) ? s : ''; };
function addDays(d, n) { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
function addMonths(d, n) { const x = new Date(d + 'T12:00:00Z'); x.setUTCMonth(x.getUTCMonth() + n); return x.toISOString().slice(0, 10); }

// Light per-instance rate limit (Blob has no counters).
const hits = new Map();
function limited(req, max, bucket) {
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || 'x').split(',')[0].trim();
  const key = (bucket || 'all') + ':' + ip;
  const t = Date.now(), h = hits.get(key) || { n: 0, t };
  if (t - h.t > 3600000) { h.n = 0; h.t = t; }
  h.n++; hits.set(key, h);
  if (hits.size > 5000) hits.clear();
  return h.n > max;
}

// ---------- records ----------
function normalize(c) {
  ['tasks', 'todos', 'deliverables', 'meetings', 'files', 'weeks', 'updates', 'requests', 'log'].forEach(k => { if (!Array.isArray(c[k])) c[k] = []; });
  c.billing = c.billing || { startDate: '', status: '', stripeCustomer: '', paymentLink: '' };
  c.delivery = c.delivery || { domains: '', inboxes: '', warmupStart: '', sendStart: '', toolLink: '', listLink: '', calendarLink: '', meetingTaker: '' };
  c.stripe = c.stripe || { customer: '', subscription: '', events: [] };
  if (!Array.isArray(c.stripe.events)) c.stripe.events = [];
  return c;
}
async function load(id) {
  if (!id || !/^c_[a-f0-9]{24}$/.test(id)) return null;
  const c = await readJSON('crm/c/' + id + '.json');
  return c ? normalize(c) : null;
}
async function save(c) {
  c.updatedAt = now();
  const fresh = c._new; delete c._new;
  await writeJSON('crm/c/' + c.id + '.json', c);
  if (fresh) await writeJSON('crm/t/' + c.token + '.json', { id: c.id });
}
async function loadAll() {
  const paths = []; let cursor;
  do {
    const page = await list({ prefix: 'crm/c/', limit: 1000, cursor });
    page.blobs.forEach(b => paths.push(b.pathname));
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  const out = [];
  for (let i = 0; i < paths.length; i += 15) {
    const chunk = await Promise.all(paths.slice(i, i + 15).map(p => readJSON(p).catch(() => null)));
    chunk.forEach(c => { if (c) out.push(normalize(c)); });
  }
  return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}
function blank(email) {
  const t = now();
  return normalize({ _new: true, id: idFor(email), token: newToken(), email, name: '', company: '', website: '', phone: '', plan: '',
    stage: 'lead', stageAt: t, createdAt: t, updatedAt: t, audit: null, checkout: null, onboarding: null, payment: null, funnel: null, target: null, notes: '' });
}
async function loadOrCreate(email) {
  const c = await load(idFor(email));
  return c ? { c, isNew: false } : { c: blank(email), isNew: true };
}
function log(c, text) {
  c.log.unshift({ at: now(), text: clean(text, 500) });
  c.log = c.log.slice(0, 400);
}
// Automatic moves only go forward, and never pull a client out of paused or cancelled.
function advance(c, stage) {
  if (c.stage === 'paused' || c.stage === 'cancelled') return;
  if (STAGES.indexOf(stage) > STAGES.indexOf(c.stage)) { c.stage = stage; c.stageAt = now(); }
}
function fill(c, b, overwrite) {
  ['name', 'company', 'website', 'phone'].forEach(f => {
    const v = clean(b[f], 300);
    if (v && (overwrite || !c[f])) c[f] = v;
  });
  if (PLANS[b.plan] && (overwrite || !c.plan)) c.plan = b.plan;
}
// Monthly target for a plan, recomputed on the server from the buyer's targeting score (never trusted from the browser).
// expected shown = emails/1000 x 2.0 interested per 1,000 x score x 50% booked x show rate; low = half, high = 3x.
function targetFromResults(results, planKey) {
  const p = PLANS[planKey];
  if (!p) return null;
  const r = results || {};
  const mRaw = Number(r.multipliers && r.multipliers.combined);
  const m = isFinite(mRaw) && mRaw > 0 ? Math.min(1.6, Math.max(0.24, mRaw)) : 1;
  const sRaw = Number(r.show);
  const show = isFinite(sRaw) ? Math.min(0.875, Math.max(0.8, sRaw)) : 0.8;
  const exp = p.emails / 1000 * 2 * m * 0.5 * show;
  return { plan: planKey, lo: Math.max(1, Math.round(exp / 2)), exp: Math.max(1, Math.round(exp)), hi: Math.max(1, Math.round(exp * 3)), source: 'plan results' };
}
// Monthly target for a client: the projection from their plan results if we have one, else the plan default.
function targetFor(c) {
  if (c.target && c.target.plan === c.plan) return c.target;
  const p = PLANS[c.plan];
  return p ? { plan: c.plan, lo: p.lo, exp: p.exp, hi: p.hi, source: 'plan default' } : null;
}

// The setup checklist each paying client gets, dated from their start date.
function applyTemplate(c) {
  const p = PLANS[c.plan];
  if (!p) return 0;
  if (!c.billing.startDate) c.billing.startDate = today();
  const s = c.billing.startDate, k = Object.keys(PLANS).indexOf(c.plan);
  const T = [
    [0, 'Review onboarding answers and plan results', false, 'Setup'],
    [1, 'Buy sending domains', true, 'Setup'],
    [2, 'Set up ' + p.inboxes + ' inboxes with SPF, DKIM and DMARC', true, 'Setup'],
    [2, 'Start inbox warm-up', true, 'Setup'],
    [3, 'Build the verified decision-maker list (~' + p.reach.toLocaleString('en-US') + ' a month)', true, 'Setup'],
    [3, 'Write sample emails in your voice', true, 'Setup'],
    [3, 'Share target list and sample emails for approval', true, 'Setup'],
    [5, 'Targets and emails approved', true, 'Setup']
  ];
  if (k >= 1) T.push([18, 'Set up show-up reminders', true, 'Launch']);
  if (k >= 2) T.push([18, 'Set up LinkedIn follow-up', true, 'Launch'], [18, 'Connect client intake for new deals', true, 'Launch']);
  if (k >= 3) T.push([18, 'Build the second offer or market campaign', true, 'Launch']);
  T.push([20, 'Load campaigns and send test emails', false, 'Launch'], [23, 'Check inbox health before launch', false, 'Launch'],
    [24, 'Sending starts', true, 'Launch'], [31, 'First weekly numbers posted', true, 'Launch'],
    [60, 'Month 2 review: list, emails and volume', true, 'Ongoing'], [89, '3-month results summary', true, 'Ongoing']);
  const have = new Set(c.tasks.map(t => t.title));
  let n = 0;
  T.forEach(([d, title, visible, group]) => {
    if (have.has(title)) return;
    c.tasks.push({ id: sid('t'), title, due: addDays(s, d), done: false, visible, group, at: now() }); n++;
  });
  c.tasks.sort((a, b) => (a.due || '9') < (b.due || '9') ? -1 : 1);
  const t = targetFor(c) || p;
  const todo = [['Keep open slots on your calendar', 'Plan for about ' + (t.exp || p.exp) + ' meetings a month from month 3. Booking links work best with at least 10 open slots a week.'],
    ['Make sure someone takes every meeting', 'Tell us in Messages if the person taking meetings changes.']];
  if (k >= 2) todo.push(['Record a 60-second intro video', 'We send it to prospects before their call. A phone video is fine. Send us the link in Messages.']);
  const haveTodo = new Set(c.todos.map(x => x.title));
  todo.forEach(([title, detail]) => { if (!haveTodo.has(title)) c.todos.push({ id: sid('d'), title, detail, done: false, at: now() }); });
  if (!c.delivery.inboxes) c.delivery.inboxes = String(p.inboxes);
  if (!c.delivery.sendStart) c.delivery.sendStart = addDays(s, 24);
  const ob = c.onboarding || {};
  if (!c.delivery.calendarLink && url(ob['Calendar link'])) c.delivery.calendarLink = url(ob['Calendar link']);
  if (!c.delivery.meetingTaker && ob['Meeting taker']) c.delivery.meetingTaker = clean(ob['Meeting taker'], 300);
  if (n) log(c, 'Setup checklist created (' + n + ' steps)');
  return n;
}
function autoTemplate(c) {
  if (PLANS[c.plan] && ACTIVE.indexOf(c.stage) >= 0 && c.stage !== 'paid' && !c.tasks.length) applyTemplate(c);
}
function dates(c) {
  const s = c.billing.startDate;
  if (!s) return null;
  return { start: s, sendingStarts: c.delivery.sendStart || addDays(s, 24), fullSpeed: addMonths(s, 2), minimumEnds: addMonths(s, 3) };
}
function monthShown(c, m) {
  return c.weeks.filter(w => w.week.slice(0, 7) === m).reduce((a, w) => a + (w.showed || 0), 0);
}

module.exports = {
  configured, readBlob, readJSON, writeJSON, put, del,
  STAGES, ACTIVE, PLANS, PAYMENT_LINKS, PRICE_TO_PLAN, INCL,
  now, today, idFor, newToken, sid, EMAIL_RE, DATE_RE, TOKEN_RE,
  clean, cleanObj, cleanDeep, int, bool, url, date, datetime, addDays, addMonths, limited,
  normalize, load, save, loadAll, blank, loadOrCreate, log, advance, fill, targetFor, targetFromResults,
  applyTemplate, autoTemplate, dates, monthShown
};
