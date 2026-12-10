const fs = require('fs');
const path = require('path');

const API_VERSION = '2023-08-01';

/* Credentials stay on the server. Prefer environment variables; fall back to the
   local APIKey.csv (app id, secret) for development only. */
function loadCredentials() {
  let appId = process.env.CASHFREE_APP_ID || process.env.CASHFREE_CLIENT_ID || '';
  let secret = process.env.CASHFREE_SECRET_KEY || process.env.CASHFREE_CLIENT_SECRET || '';
  if (appId && secret) return { appId, secret };

  const candidates = [
    path.join(process.cwd(), 'APIKey.csv'),
    path.join(process.cwd(), 'apikey.csv'),
    path.join(__dirname, '..', 'APIKey.csv'),
    path.join(__dirname, '..', 'apikey.csv')
  ];
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (!text) continue;
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (!lines.length) continue;
      let cols = lines[0].split(',').map((c) => c.trim());
      if (!cols[0] || !cols[1]) continue;
      if (/key|secret|app.?id|client/i.test(cols[0]) && lines[1]) {
        cols = lines[1].split(',').map((c) => c.trim());
      }
      if (cols[0] && cols[1]) return { appId: cols[0], secret: cols[1] };
    } catch (err) {
      /* try the next candidate */
    }
  }
  return { appId: '', secret: '' };
}

function apiBase(appId) {
  const mode = String(process.env.CASHFREE_ENV || '').toLowerCase();
  if (mode === 'sandbox') return { mode: 'sandbox', host: 'https://sandbox.cashfree.com' };
  if (/^TEST/i.test(appId)) return { mode: 'sandbox', host: 'https://sandbox.cashfree.com' };
  return { mode: 'production', host: 'https://api.cashfree.com' };
}

function requestOrigin(req) {
  const configured = process.env.APP_ORIGIN || process.env.SITE_ORIGIN || '';
  if (configured) return String(configured).replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (err) { return {}; }
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function digits(value, max) {
  const d = String(value || '').replace(/\D/g, '');
  return max ? d.slice(-max) : d;
}

async function cashfree(host, urlPath, options) {
  const res = await fetch(host + urlPath, options);
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (err) { data = {}; }
  return { ok: res.ok, status: res.status, data };
}

module.exports = async function handler(req, res) {
  const { appId, secret } = loadCredentials();
  if (!appId || !secret) {
    send(res, 500, { message: 'Online payment is not configured. Set CASHFREE_APP_ID and CASHFREE_SECRET_KEY.' });
    return;
  }

  const base = apiBase(appId);
  const headers = {
    'x-client-id': appId,
    'x-client-secret': secret,
    'x-api-version': API_VERSION,
    'accept': 'application/json',
    'content-type': 'application/json'
  };

  const parsed = new URL(req.url || '/', 'http://localhost');
  const action = String((req.query && req.query.action) || parsed.searchParams.get('action') || '').trim();

  try {
    if (action === 'create' && req.method === 'POST') {
      const body = await readBody(req);
      const order = body.order || {};
      const amount = Math.round(Number(order.amount) * 100) / 100;
      const name = String(order.name || '').trim().slice(0, 100);
      const email = String(order.email || '').trim();
      const phone = digits(order.phone, 10);
      if (!(amount >= 1)) { send(res, 400, { message: 'Invalid order amount.' }); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { send(res, 400, { message: 'Invalid email for payment.' }); return; }
      if (phone.length !== 10) { send(res, 400, { message: 'Invalid phone number for payment.' }); return; }

      const origin = requestOrigin(req);
      if (!origin) { send(res, 400, { message: 'Could not determine the site URL for the payment return.' }); return; }

      const safeId = String(order.id || 'AUR').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 34) || 'AUR';
      const cfOrderId = `${safeId}-${Date.now().toString(36).toUpperCase()}`;

      const payload = {
        order_id: cfOrderId,
        order_amount: amount,
        order_currency: 'INR',
        customer_details: {
          customer_id: cfOrderId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 50),
          customer_name: name || 'AURA VERCEL customer',
          customer_email: email,
          customer_phone: phone
        },
        order_meta: { return_url: `${origin}/?cf_order={order_id}` },
        order_note: `AURA VERCEL order ${safeId}`
      };

      const result = await cashfree(base.host, '/pg/orders', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      });
      if (!result.ok) {
        send(res, result.status || 502, {
          message: result.data.message || result.data.detail || 'Cashfree could not create the order.'
        });
        return;
      }
      if (!result.data.payment_session_id) {
        send(res, 502, { message: 'Cashfree did not return a payment session.' });
        return;
      }
      send(res, 200, {
        order_id: result.data.order_id || cfOrderId,
        payment_session_id: result.data.payment_session_id,
        mode: base.mode,
        amount
      });
      return;
    }

    if (action === 'status') {
      const orderId = String((req.query && req.query.order_id) || parsed.searchParams.get('order_id') || '').trim();
      if (!orderId) { send(res, 400, { message: 'Missing order id.' }); return; }
      const result = await cashfree(base.host, '/pg/orders/' + encodeURIComponent(orderId), {
        method: 'GET',
        headers
      });
      if (!result.ok) {
        send(res, result.status || 502, { message: result.data.message || 'Could not verify the payment.' });
        return;
      }
      send(res, 200, {
        order_id: result.data.order_id,
        order_status: result.data.order_status,
        order_amount: result.data.order_amount,
        mode: base.mode
      });
      return;
    }

    send(res, 400, { message: 'Unknown action.' });
  } catch (err) {
    send(res, 502, { message: 'Payment service is unavailable. Please try again.' });
  }
};
