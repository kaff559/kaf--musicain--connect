'use strict';

// Stripe Identity webhook — the one and only place a verification actually
// gets marked as confirmed. The /verify-id/start endpoints in
// server/routes/musicians.js and server/routes/equipment.js only ever set
// id_verification_status to 'pending'; this is the single source of truth
// that flips it (and the id_verified flag the rest of the app already
// reads) to 'verified' or 'failed', because it's the one signal that
// actually comes from Stripe rather than from the browser.
//
// Setup (Stripe Dashboard -> Developers -> Webhooks -> Add endpoint):
//   URL:    https://kafmusicianconnect.com/api/webhooks/stripe
//   Events: identity.verification_session.verified
//           identity.verification_session.requires_input
// Copy the "Signing secret" shown there into STRIPE_WEBHOOK_SECRET on the
// server (Render -> Environment). Until that's set, this endpoint rejects
// every request with a clear error rather than silently accepting
// unverified calls.

const db = require('../db');
const { HttpError } = require('../lib/router');
const stripeIdentity = require('../lib/stripe-identity');

function applyResult(subjectType, subjectProfileId, sessionId, outcome) {
  const table = subjectType === 'equipment_owner' ? 'equipment_owner_profiles' : 'musician_profiles';
  const row = db.prepare(`SELECT id, id_verification_session_id FROM ${table} WHERE id = ?`).get(subjectProfileId);
  if (!row) return; // profile deleted since the session was created — nothing to update.
  // Ignore events for a session that's since been superseded by a newer
  // verification attempt on the same profile (belt and suspenders — see
  // db.js's comment on id_verification_session_id).
  if (row.id_verification_session_id && row.id_verification_session_id !== sessionId) return;
  if (outcome === 'verified') {
    db.prepare(`UPDATE ${table} SET id_verified = 1, id_verification_status = 'verified' WHERE id = ?`).run(subjectProfileId);
  } else {
    db.prepare(`UPDATE ${table} SET id_verification_status = 'failed' WHERE id = ?`).run(subjectProfileId);
  }
}

function register(router) {
  router.post('/api/webhooks/stripe', async (ctx) => {
    if (!stripeIdentity.webhookConfigured()) {
      throw new HttpError(503, 'Stripe webhook secret not configured on this server');
    }
    stripeIdentity.verifyWebhookSignature(
      ctx.rawBody || '',
      ctx.req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
    let event;
    try {
      event = JSON.parse(ctx.rawBody);
    } catch (e) {
      throw new HttpError(400, 'Invalid JSON payload');
    }

    const session = event.data && event.data.object;
    const metadata = (session && session.metadata) || {};
    const subjectType = metadata.subjectType;
    const subjectProfileId = metadata.subjectProfileId && Number(metadata.subjectProfileId);

    if (subjectType && subjectProfileId) {
      if (event.type === 'identity.verification_session.verified') {
        applyResult(subjectType, subjectProfileId, session.id, 'verified');
      } else if (event.type === 'identity.verification_session.requires_input') {
        applyResult(subjectType, subjectProfileId, session.id, 'failed');
      }
      // Other event types (processing, canceled, redacted, etc.) are
      // acknowledged below but don't change anything in the DB yet.
    }

    // Always 200 once the signature checks out, even for event types above
    // we don't act on — Stripe retries on non-2xx, and we don't want retries
    // for events we're intentionally ignoring.
    return { received: true };
  });
}

module.exports = { register };
