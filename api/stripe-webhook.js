// /api/stripe-webhook.js
// Puts every Stripe payment into the CRM the moment it happens.
// Needs STRIPE_WEBHOOK_SECRET (the endpoint's signing secret, whsec_...) in Vercel. Until it is set this
// returns 503, and Stripe keeps retrying each event for up to 3 days, so nothing is lost.

const crypto = require('crypto');
const C = require('../lib/crm-core.js');

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', d => { size += d.length; if (size > 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Stripe signature: header "t=TIMESTAMP,v1=HEX[,v1=HEX]" over "TIMESTAMP.RAW_BODY" with HMAC-SHA256.
function verify(raw, header, secret, toleranceSec) {
  if (!header || !secret) return false;
  const parts = {}; const v1 = [];
  String(header).split(',').forEach(kv => { const i = kv.indexOf('='); if (i < 0) return; const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim(); if (k === 'v1') v1.push(v); else parts[k] = v; });
  const t = parseInt(parts.t, 10);
  if (!t || !v1.length) return false;
  if (Math.abs(Date.now() / 1000 - t) > (toleranceSec || 300)) return false;
  const expected = crypto.createHmac('sha256', secret).update(t + '.').update(raw).digest('hex');
  const e = Buffer.from(expected);
  return v1.some(sig => { const s = Buffer.from(sig); return s.length === e.length && crypto.timingSafeEqual(s, e); });
}

const money = cents => '$' + (Math.round(Number(cents) || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

async function findClient(email, ref, customer) {
  if (ref && /^c_[a-f0-9]{24}$/.test(ref)) { const c = await C.load(ref); if (c) return { c, isNew: false }; }
  if (customer) { const link = await C.readJSON('crm/s/' + customer + '.json'); if (link) { const c = await C.load(link.id); if (c) return { c, isNew: false }; } }
  if (email && C.EMAIL_RE.test(email)) return C.loadOrCreate(email.toLowerCase());
  return { c: null, isNew: false };
}

async function handle(evt) {
  const o = (evt.data && evt.data.object) || {};
  const type = evt.type;

  if (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded' || type === 'checkout.session.async_payment_failed') {
    const d = o.customer_details || {};
    const email = (d.email || o.customer_email || '').toLowerCase();
    const { c, isNew } = await findClient(email, o.client_reference_id, o.customer);
    if (!c) return 'no client';
    if (c.stripe.events.indexOf(evt.id) >= 0) return 'duplicate';
    c.stripe.events = [evt.id].concat(c.stripe.events).slice(0, 60);
    const plan = C.PAYMENT_LINKS[o.payment_link] || C.PRICE_TO_PLAN[o.amount_subtotal] || '';
    const website = ((o.custom_fields || []).find(f => f.key === 'website') || {}).text;
    const business = d.business_name || (o.collected_information && o.collected_information.business_name) || '';
    C.fill(c, { name: d.name || d.individual_name, company: business, phone: d.phone, website: website && website.value }, false);
    const paid = type !== 'checkout.session.async_payment_failed' && (o.payment_status === 'paid' || o.payment_status === 'no_payment_required');
    if (!paid) {
      C.advance(c, 'checkout');
      C.log(c, type === 'checkout.session.async_payment_failed' ? 'Stripe payment failed for ' + (plan ? 'the ' + C.PLANS[plan].name + ' plan' : 'a plan') : 'Finished Stripe checkout, payment still pending (' + (o.payment_status || 'unknown') + ')');
      if (isNew) C.log(c, 'New contact from Stripe checkout');
      await C.save(c);
      return 'not paid yet';
    }
    if (plan) {
      c.plan = plan;
      const t = C.targetFromResults(c.funnel && c.funnel.results, plan);
      if (t && c.funnel) c.target = t;
    }
    c.stripe.customer = o.customer || c.stripe.customer;
    c.stripe.subscription = o.subscription || c.stripe.subscription;
    if (o.customer) {
      c.billing.stripeCustomer = 'https://dashboard.stripe.com/customers/' + o.customer;
      await C.writeJSON('crm/s/' + o.customer + '.json', { id: c.id });
    }
    if (!c.billing.startDate) c.billing.startDate = C.today();
    c.billing.status = o.payment_status === 'paid' || o.payment_status === 'no_payment_required' ? 'current' : (c.billing.status || '');
    c.payment = Object.assign({}, c.payment || {}, {
      at: C.now(), session: o.id, amount: o.amount_total, subtotal: o.amount_subtotal, currency: o.currency,
      subscription: o.subscription || '', customer: o.customer || '', confirmed: true,
      note: 'Paid through Stripe' + (o.amount_total === 0 ? ' with a 100% discount code' : '') + ', confirmed by Stripe.'
    });
    C.advance(c, 'paid');
    C.log(c, 'Paid ' + money(o.amount_total) + ' for ' + (plan ? 'the ' + C.PLANS[plan].name + ' plan' : 'a plan') + ' (Stripe confirmed)');
    if (isNew) C.log(c, 'New contact from Stripe checkout');
    await C.save(c);
    return 'paid';
  }

  if (type === 'invoice.paid' || type === 'invoice.payment_failed') {
    if (o.billing_reason === 'subscription_create') return 'first invoice, handled by checkout';
    const { c } = await findClient((o.customer_email || '').toLowerCase(), '', o.customer);
    if (!c) return 'no client';
    if (c.stripe.events.indexOf(evt.id) >= 0) return 'duplicate';
    c.stripe.events = [evt.id].concat(c.stripe.events).slice(0, 60);
    if (type === 'invoice.paid') { c.billing.status = 'current'; C.log(c, 'Monthly payment received: ' + money(o.amount_paid)); }
    else { c.billing.status = 'overdue'; C.log(c, 'Monthly payment failed: ' + money(o.amount_due) + '. Stripe will retry.'); }
    await C.save(c);
    return type;
  }

  if (type === 'customer.subscription.deleted') {
    const { c } = await findClient('', '', o.customer);
    if (!c) return 'no client';
    if (c.stripe.events.indexOf(evt.id) >= 0) return 'duplicate';
    c.stripe.events = [evt.id].concat(c.stripe.events).slice(0, 60);
    c.billing.status = 'ended';
    if (c.stage !== 'cancelled') { c.stage = 'cancelled'; c.stageAt = C.now(); }
    C.log(c, 'Subscription ended in Stripe');
    await C.save(c);
    return 'ended';
  }

  return 'ignored';
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !C.configured()) return res.status(503).json({ error: 'Webhook not configured yet' });
  let raw;
  try { raw = await readRaw(req); } catch (e) { return res.status(413).json({ error: 'Too large' }); }
  if (!verify(raw, req.headers['stripe-signature'], secret)) return res.status(400).json({ error: 'Bad signature' });
  let evt;
  try { evt = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).json({ error: 'Bad JSON' }); }
  try {
    if (evt.id && /^evt_[A-Za-z0-9]+$/.test(evt.id)) {
      const mark = 'crm/evt/' + evt.id + '.json';
      if (await C.readJSON(mark)) return res.status(200).json({ received: true, result: 'duplicate' });
      await C.writeJSON(mark, { at: C.now(), type: evt.type });
    }
    const result = await handle(evt);
    return res.status(200).json({ received: true, result });
  } catch (e) {
    console.error('Stripe webhook error:', evt && evt.type, e && e.message);
    return res.status(500).json({ error: 'Server error' });
  }
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
module.exports._test = { verify, handle };
