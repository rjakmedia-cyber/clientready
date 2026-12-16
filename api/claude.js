// /api/claude.js
// Admin-only proxy to the Anthropic API. It used to be open to anyone, which let any website spend
// the ANTHROPIC_API_KEY credits. It now needs the same x-admin-key header the CRM uses.
const crypto = require('crypto');

function sameKey(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'Method not allowed' } });
  if (!process.env.ADMIN_KEY || !sameKey(req.headers['x-admin-key'], process.env.ADMIN_KEY)) {
    return res.status(401).json({ error: { message: 'Not authorized' } });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: { message: 'AI service not configured' } });
  const b = req.body || {};
  const body = {
    model: String(b.model || 'claude-sonnet-4-5').slice(0, 60),
    max_tokens: Math.min(Number(b.max_tokens) || 1000, 4000),
    messages: Array.isArray(b.messages) ? b.messages.slice(0, 40) : []
  };
  if (b.system) body.system = String(b.system).slice(0, 20000);
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    return res.status(response.status).json(data);
  } catch (err) {
    return res.status(500).json({ error: { message: 'AI service temporarily unavailable' } });
  }
};
