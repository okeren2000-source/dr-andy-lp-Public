import { createHash } from 'node:crypto';

// This repo is public: every URL, key and token comes from Vercel env vars.
//   CRM_URL               ZebraCRM landing_page.php URL, including landing_page_key
//   META_PIXEL_ID, META_CAPI_TOKEN, META_TEST_EVENT_CODE (testing only)
//   RESEND_API_KEY, LEAD_EMAIL_TO, LEAD_EMAIL_FROM
//   RECAPTCHA_SECRET_KEY
const ALLOWED_ORIGINS = [
  'https://clinic.dr-andy.co.il',
  'https://lp.dr-andy.co.il',
  'https://dr-andy-lp-public.vercel.app',
];
const EVENT_NAME = 'Track_Andy';
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v26.0';

const sha256 = (v) => createHash('sha256').update(v).digest('hex');
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);

function post(url, options, ms) {
  return fetch(url, { method: 'POST', signal: AbortSignal.timeout(ms), ...options });
}
const postJson = (url, data, ms, headers = {}) =>
  post(url, { headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) }, ms);

// Same rules as the old zap's paths, but each lead takes exactly one route, and a lead that
// matches no rule goes to the CRM as "other" instead of being dropped.
function channelOf({ utmSource, utmCampaign, fbc, fbclid, gclid }) {
  const src = utmSource.toLowerCase();
  if (src.includes('google')) return 'google';
  if (/facebook|fb|^(ig|msg|an|th)/.test(src) || utmCampaign.toLowerCase().includes('facebook') || fbc || fbclid) {
    return 'facebook';
  }
  return gclid ? 'google' : 'other';
}

function crmFields(lead) {
  const base = { phone: lead.phone, full_name: lead.name };
  if (lead.channel === 'google') return { ...base, campaign: 'Or-Keren-Google', gclid: lead.gclid };
  // The CRM's gclid field holds fbc for Facebook leads; the offline conversions rely on it.
  if (lead.channel === 'facebook') return { ...base, campaign: 'Or-Keren-Facebook', gclid: lead.fbc };
  return { ...base, campaign: 'אחר' };
}

async function isHuman(token) {
  const r = await post('https://www.google.com/recaptcha/api/siteverify', {
    body: new URLSearchParams({ secret: process.env.RECAPTCHA_SECRET_KEY || '', response: str(token, 5000) }),
  }, 8000);
  const d = await r.json();
  return d.success === true && d.score >= 0.5;
}

// 'ok' = CRM confirmed. 'failed' = surely not saved. 'unknown' = no clear answer, may be saved.
async function sendToCrm(lead) {
  const url = process.env.CRM_URL;
  if (!url) return { status: 'failed', detail: 'CRM_URL is not set' };
  let last;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await post(url, {
        body: new URLSearchParams(crmFields(lead)),
      }, 10000);
      const text = await r.text();
      const code = text.match(/<code>\s*(-?\d+)\s*<\/code>/)?.[1];
      if (r.ok && code === '0') {
        return { status: 'ok', id: text.match(/<identifier>\s*(\d+)/)?.[1] || '' };
      }
      // Zebra answers HTTP 200 with a non-zero code when it refuses a lead.
      if (code !== undefined) return { status: 'failed', detail: `CRM code ${code}` };
      if (r.status >= 400 && r.status < 500) return { status: 'failed', detail: `HTTP ${r.status}` };
      return { status: 'unknown', detail: `HTTP ${r.status}, unrecognized answer` };
    } catch (e) {
      const cause = e.cause?.code || e.name;
      // Retry only when the request never reached the CRM, so a lead is not entered twice.
      if (!['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(cause)) {
        return { status: 'unknown', detail: cause };
      }
      last = { status: 'failed', detail: cause };
    }
  }
  return last;
}

async function sendToMeta(lead) {
  const { META_PIXEL_ID: pixel, META_CAPI_TOKEN: token, META_TEST_EVENT_CODE: testCode } = process.env;
  if (!pixel || !token) return 'skipped';
  const [first, ...rest] = lead.name.toLowerCase().split(/\s+/);
  const user_data = {
    ph: [sha256('972' + lead.phone.slice(1))],
    fn: [sha256(first)],
    country: [sha256('il')],
  };
  if (rest.length) user_data.ln = [sha256(rest.join(' '))];
  if (lead.ip) user_data.client_ip_address = lead.ip;
  if (lead.userAgent) user_data.client_user_agent = lead.userAgent;
  if (lead.fbc) user_data.fbc = lead.fbc;
  if (lead.fbp) user_data.fbp = lead.fbp;

  const r = await postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${pixel}/events`, {
    data: [{
      event_name: EVENT_NAME,
      event_time: Math.floor(Date.now() / 1000),
      event_id: lead.eventId,
      event_source_url: lead.pageUrl,
      action_source: 'website',
      user_data,
    }],
    access_token: token,
    ...(testCode ? { test_event_code: testCode } : {}),
  }, 8000);
  if (!r.ok) {
    // Codes only: Meta's message text can repeat the token.
    const { code, error_subcode: sub, type } = (await r.json().catch(() => ({}))).error || {};
    throw new Error(`Meta HTTP ${r.status} code=${code} subcode=${sub} type=${type}`);
  }
  return 'sent';
}

async function sendEmail(lead, problem) {
  const { RESEND_API_KEY: key, LEAD_EMAIL_TO: to, LEAD_EMAIL_FROM: from } = process.env;
  if (!key || !to) return false;
  const name = lead.name.replace(/[\r\n]+/g, ' ');
  try {
    const r = await postJson('https://api.resend.com/emails', {
      from: from || 'onboarding@resend.dev',
      to: [to],
      subject: problem
        ? `לבדוק ב-CRM: ליד dr-andy.co.il - ${name}`
        : `פנייה חדשה מהאתר - dr-andy.co.il - ${name}`,
      text: [
        ...(problem ? [`ייתכן שהליד לא נקלט ב-CRM (${problem}). יש לבדוק ולהזין ידנית אם חסר.`, ''] : []),
        `name: ${lead.name}`, `phone: ${lead.phone}`, `interest: ${lead.interest}`,
        `source: ${lead.utmSource}`, `campaign: ${lead.utmCampaign}`, `CRM campaign: ${crmFields(lead).campaign}`,
        lead.channel === 'facebook' ? `fbclid: ${lead.fbclid}` : `gclid: ${lead.gclid}`,
        `Event_ID: ${lead.eventId}`,
      ].join('\n'),
    }, 8000, { Authorization: `Bearer ${key}` });
    return r.ok;
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!ALLOWED_ORIGINS.includes(origin)) return res.status(403).json({ ok: false, error: 'Forbidden' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { recaptcha_token, hp_field, ...form } = body || {};
  if (hp_field) return res.status(403).json({ ok: false, error: 'Forbidden' });

  const lead = {
    name: str(form.full_name, 100),
    phone: str(form.phone_number, 20),
    interest: str(form.interest, 100),
    utmSource: str(form.utm_source),
    utmCampaign: str(form.utm_campaign),
    gclid: str(form.gclid, 1000),
    fbclid: str(form.fbclid, 1000),
    eventId: str(form.event_id, 100),
    pageUrl: str(form.page_url, 2000),
    fbc: str(form.fbc, 1000),
    fbp: str(form.fbp, 200),
    ip: str(req.headers['x-forwarded-for']).split(',')[0].trim() || str(form.user_ip, 60),
    userAgent: str(req.headers['user-agent'] || form.user_agent, 1000),
  };
  lead.channel = channelOf(lead);
  if (/\d/.test(lead.name) || lead.name.split(/\s+/).filter((w) => w.length >= 2).length < 2) {
    return res.status(422).json({ ok: false, error: 'Invalid name' });
  }
  if (!/^0\d{9}$/.test(lead.phone)) {
    return res.status(422).json({ ok: false, error: 'Invalid phone' });
  }
  if (!lead.interest) return res.status(422).json({ ok: false, error: 'Missing interest' });

  try {
    if (!(await isHuman(recaptcha_token))) {
      return res.status(400).json({ ok: false, error: 'reCAPTCHA verification failed' });
    }
  } catch {
    return res.status(502).json({ ok: false, error: 'reCAPTCHA unavailable' });
  }

  const crm = await sendToCrm(lead);
  // Logs carry the event id only, never the person's details.
  console.log('crm', lead.eventId, lead.channel, crm.status, crm.id || crm.detail);

  // No confirmation from the CRM: the alert email carries the lead's details, so it is not lost.
  if (crm.status !== 'ok' && !(await sendEmail(lead, crm.detail))) {
    console.error('LEAD NOT SAVED', lead.eventId);
    return res.status(502).json({ ok: false, error: 'Upstream error' });
  }

  const [meta, email] = await Promise.allSettled([
    // Every lead, whatever its source: Meta also matches by phone, fbp and IP, and decides attribution.
    sendToMeta(lead),
    crm.status === 'ok' ? sendEmail(lead) : true,
  ]);
  if (meta.status === 'rejected') console.error('meta', lead.eventId, meta.reason?.message);
  if (email.value !== true) console.error('email not sent', lead.eventId);
  return res.status(200).json({ ok: true });
}
