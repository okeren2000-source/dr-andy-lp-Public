const ALLOWED_ORIGINS = [
  'https://clinic.dr-andy.co.il',
  'https://lp.dr-andy.co.il',
  'https://dr-andy-lp-public.vercel.app',
];

// Set in Vercel project env vars. Never commit the webhook URL: this repo is public.
const ZAPIER_URL = process.env.ZAPIER_WEBHOOK_URL;
// Optional shared secret, sent to Zapier as `lead_secret`; the Zap's Filter step should require it.
const LEAD_SECRET = process.env.LEAD_SECRET;
const RECAPTCHA_VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';
const RECAPTCHA_SCORE_THRESHOLD = 0.5;

async function verifyRecaptcha(token, ip) {
  const secret = process.env.RECAPTCHA_SECRET_KEY;
  if (!secret) return true; // skip if not configured

  if (!token) return false;

  const params = new URLSearchParams({ secret, response: token });
  if (ip) params.set('remoteip', ip);

  const verifyRes = await fetch(RECAPTCHA_VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });

  if (!verifyRes.ok) return false;
  const data = await verifyRes.json();
  return data.success === true && data.score >= RECAPTCHA_SCORE_THRESHOLD;
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';

  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  if (!ALLOWED_ORIGINS.includes(origin)) {
    return res.status(403).json({ ok: false, error: 'Forbidden' });
  }

  // Body may arrive as a raw string (text/plain) due to no-cors fetch mode
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  body = body || {};

  const { recaptcha_token, hp_field, lead_secret: _ignored, ...zapierPayload } = body;

  if (hp_field) {
    return res.status(403).json({ ok: false, error: 'Forbidden' });
  }

  const name = String(zapierPayload.full_name || '').trim();
  const phone = String(zapierPayload.phone_number || '').trim();
  const interest = String(zapierPayload.interest || '').trim();

  // Mirror the client-side rules so empty or malformed leads never reach Zapier.
  if (/\d/.test(name) || name.split(/\s+/).filter(w => w.length >= 2).length < 2) {
    return res.status(422).json({ ok: false, error: 'Invalid name' });
  }
  if (!/^0\d{9}$/.test(phone)) {
    return res.status(422).json({ ok: false, error: 'Invalid phone' });
  }
  if (!interest) {
    return res.status(422).json({ ok: false, error: 'Missing interest' });
  }

  const clientIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || '';
  const isHuman = await verifyRecaptcha(recaptcha_token, clientIp);
  if (!isHuman) {
    return res.status(403).json({ ok: false, error: 'reCAPTCHA failed' });
  }

  if (!ZAPIER_URL) {
    console.error('ZAPIER_WEBHOOK_URL is not set');
    return res.status(500).json({ ok: false, error: 'Server misconfigured' });
  }

  if (LEAD_SECRET) zapierPayload.lead_secret = LEAD_SECRET;

  const zapierRes = await fetch(ZAPIER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(zapierPayload),
  });

  if (!zapierRes.ok) {
    return res.status(502).json({ ok: false, error: 'Upstream error' });
  }

  return res.status(200).json({ ok: true });
}
