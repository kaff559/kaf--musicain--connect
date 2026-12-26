'use strict';

// Minimal Stripe Identity helper built on Node's native fetch — same
// "nothing but what ships in Node" pattern as lib/paypal.js and lib/email.js.
// No `stripe` npm dependency is added; this talks to Stripe's REST API
// directly (https://docs.stripe.com/identity) with HTTP Basic auth (the
// secret key as the username, no password), and verifies webhook signatures
// by hand using Node's built-in crypto module.
//
// Configure via environment variables on the host (Render -> Environment):
//   STRIPE_SECRET_KEY      - required for real verification sessions. Starts
//                            with sk_test_ (sandbox) or sk_live_ (real
//                            money/real verifications). Keep this secret —
//                            it never goes to the frontend.
//   STRIPE_WEBHOOK_SECRET  - required to accept Stripe's webhook callbacks.
//                            Starts with whsec_. Get it from the Stripe
//                            Dashboard -> Developers -> Webhooks, once a
//                            webhook endpoint is added for this app's
//                            /api/webhooks/stripe URL subscribed to the
//                            identity.verification_session.* events.
//
// If STRIPE_SECRET_KEY isn't set, createVerificationSession runs in "demo
// mode": it fabricates a fake session id and returns no hosted url, so the
// caller (server/routes/musicians.js, server/routes/equipment.js) falls back
// to the old instant "(demo)" verify behavior. That keeps the whole ID
// verification flow working end to end with zero setup, the same way
// lib/paypal.js degrades to demo mode when its credentials are unset.
// Setting the real credentials is the only thing that switches this from
// demo to live; nothing else in the app needs to change.

const STRIPE_API_BASE = 'https://api.stripe.com/v1';

function isConfigured() {
  return !!process.env.STRIPE_SECRET_KEY;
}

function webhookConfigured() {
  return !!process.env.STRIPE_WEBHOOK_SECRET;
}

function randomId(prefix) {
  return `${prefix}_demo_${require('crypto').randomBytes(8).toString('hex')}`;
}

// Stripe's API takes application/x-www-form-urlencoded with bracket
// notation for nested objects, e.g. metadata[subjectProfileId]=12 — not
// JSON. This flattens a plain object one level deep (all we need here).
function toFormBody(obj) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') {
      for (const [subKey, subValue] of Object.entries(value)) {
        if (subValue === undefined || subValue === null) continue;
        params.append(`${key}[${subKey}]`, String(subValue));
      }
    } else {
      params.append(key, String(value));
    }
  }
  return params.toString();
}

async function stripeRequest(method, urlPath, formBody) {
  const auth = Buffer.from(`${process.env.STRIPE_SECRET_KEY}:`).toString('base64');
  const res = await fetch(`${STRIPE_API_BASE}${urlPath}`, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: formBody,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (data.error && data.error.message) || `Stripe API error (${res.status})`;
    throw Object.assign(new Error(message), { statusCode: 502 });
  }
  return data;
}

// subjectType: 'musician' | 'equipment_owner' — subjectProfileId: the row id
// in musician_profiles / equipment_owner_profiles. Both go into the
// session's metadata so the webhook handler knows which profile to update
// without trusting anything the browser sends back on return.
async function createVerificationSession({ subjectType, subjectProfileId, returnUrl }) {
  if (!isConfigured()) {
    return { demo: true, id: randomId('vs'), url: null, status: 'verified' };
  }
  const data = await stripeRequest('POST', '/identity/verification_sessions', toFormBody({
    type: 'document',
    'options[document][require_matching_selfie]': 'true',
    return_url: returnUrl,
    metadata: { subjectType, subjectProfileId },
  }));
  return { demo: false, id: data.id, url: data.url, status: data.status };
}

async function retrieveVerificationSession(id) {
  if (!isConfigured() || !id || id.startsWith('vs_demo_')) return null;
  return stripeRequest('GET', `/identity/verification_sessions/${encodeURIComponent(id)}`);
}

// Verifies the `Stripe-Signature` header against the raw (unparsed) request
// body per Stripe's documented scheme: HMAC-SHA256 of "<timestamp>.<raw
// body>" using the webhook signing secret, compared to the v1 signature(s)
// in the header. toleranceSeconds guards against replayed old payloads.
function verifyWebhookSignature(rawBody, signatureHeader, secret, toleranceSeconds = 300) {
  if (!signatureHeader) throw Object.assign(new Error('Missing Stripe-Signature header'), { statusCode: 400 });
  const parts = Object.fromEntries(
    signatureHeader.split(',').map((kv) => {
      const idx = kv.indexOf('=');
      return [kv.slice(0, idx), kv.slice(idx + 1)];
    })
  );
  const timestamp = parts.t;
  const signatures = signatureHeader.split(',').filter((kv) => kv.startsWith('v1=')).map((kv) => kv.slice(3));
  if (!timestamp || !signatures.length) {
    throw Object.assign(new Error('Malformed Stripe-Signature header'), { statusCode: 400 });
  }
  const expected = require('crypto')
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const matches = signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8');
    return sigBuf.length === expectedBuf.length && require('crypto').timingSafeEqual(sigBuf, expectedBuf);
  });
  if (!matches) throw Object.assign(new Error('Stripe webhook signature mismatch'), { statusCode: 400 });
  const age = Date.now() / 1000 - Number(timestamp);
  if (!(age >= 0 && age <= toleranceSeconds)) {
    throw Object.assign(new Error('Stripe webhook timestamp outside tolerance'), { statusCode: 400 });
  }
  return true;
}

module.exports = {
  isConfigured,
  webhookConfigured,
  createVerificationSession,
  retrieveVerificationSession,
  verifyWebhookSignature,
};
