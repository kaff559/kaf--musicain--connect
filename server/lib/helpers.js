'use strict';

const db = require('../db');
const { HttpError } = require('./router');

// Set via an environment variable (Render -> Environment: SERVICE_FEE_RATE,
// e.g. "0.10" for 10%) rather than hardcoded, so the take rate can be turned
// on/off without a code change — same "flip a switch later" pattern as
// PAYPAL_CLIENT_ID/PAYPAL_CLIENT_SECRET. Defaults to 0 (free) for now: while the marketplace is
// still building up both musicians/equipment owners and clients, charging a
// fee on top would just be friction neither side has a reason to accept
// yet. A client is charged exactly the rate/rental price with $0 added, and
// the seller is paid out that same full amount at completion — see
// server/routes/bookings.js and rentals.js's /complete handlers.
const SERVICE_FEE_RATE = process.env.SERVICE_FEE_RATE != null ? parseFloat(process.env.SERVICE_FEE_RATE) : 0;

function requireAuth(ctx) {
  if (!ctx.user) throw new HttpError(401, 'Login required');
  if (ctx.user.suspended) throw new HttpError(403, 'Account suspended: ' + (ctx.user.suspension_reason || 'contact support'));
  return ctx.user;
}

function requireRole(ctx, ...roles) {
  const u = requireAuth(ctx);
  if (!roles.includes(u.role)) throw new HttpError(403, 'Not authorized for this action');
  return u;
}

// Blocks the "posting"/transacting actions (publishing a talent profile,
// posting or applying to a job, requesting or accepting a booking, listing
// or renting equipment) for an under-18 account until a parent/guardian has
// approved it. Read-only actions (browsing, viewing a dashboard) are left
// alone — only call this from handlers that create or publish something.
function requireConsentCleared(user) {
  if (user.consent_status === 'pending') {
    throw new HttpError(403, "This account needs a parent or guardian to approve it first — we emailed them a confirmation link. Once they approve, this will be available.");
  }
  if (user.consent_status === 'denied') {
    throw new HttpError(403, 'A parent or guardian did not approve this account, so this action is not available. Contact support if you think this is a mistake.');
  }
}

function notify(userId, message, type = 'info') {
  db.prepare('INSERT INTO notifications (user_id, message, type) VALUES (?, ?, ?)').run(userId, message, type);
}

function calcServiceFee(amount) {
  return Math.round(amount * SERVICE_FEE_RATE * 100) / 100;
}

function parseJsonSafe(str, fallback) {
  try { return JSON.parse(str); } catch (e) { return fallback; }
}

function musicianProfileForUser(userId) {
  return db.prepare('SELECT * FROM musician_profiles WHERE user_id = ?').get(userId);
}

function equipmentOwnerProfileForUser(userId) {
  return db.prepare('SELECT * FROM equipment_owner_profiles WHERE user_id = ?').get(userId);
}

function serializeMusicianProfile(p) {
  if (!p) return null;
  const stats = db.prepare('SELECT COUNT(*) AS cnt, AVG(rating) AS avg FROM reviews WHERE musician_profile_id = ?').get(p.id);
  return {
    id: p.id,
    userId: p.user_id,
    stageName: p.stage_name,
    instruments: parseJsonSafe(p.instruments, []),
    genres: parseJsonSafe(p.genres, []),
    bio: p.bio,
    hourlyRate: p.hourly_rate,
    city: p.city,
    state: p.state,
    country: p.country,
    lat: p.lat,
    lng: p.lng,
    emergencyAvailable: !!p.emergency_available,
    hasInsurance: !!p.has_insurance,
    idVerified: !!p.id_verified,
    idVerificationStatus: p.id_verification_status || 'unverified',
    backupForProfileId: p.backup_for_profile_id,
    strikes: p.strikes,
    mediaUrls: parseJsonSafe(p.media_urls, []),
    videoUrl: p.video_url,
    photoUrl: p.photo_url || null,
    galleryUrls: parseJsonSafe(p.gallery_urls, []),
    eventTypes: parseJsonSafe(p.event_types, []),
    skillLevels: parseJsonSafe(p.skill_levels, {}),
    yearsExperience: p.years_experience != null ? p.years_experience : null,
    readsChordCharts: !!p.reads_chord_charts,
    readsNashvilleNumbers: !!p.reads_nashville_numbers,
    readsSheetMusic: !!p.reads_sheet_music,
    ownsEquipment: !!p.owns_equipment,
    canLeadRehearsals: !!p.can_lead_rehearsals,
    availabilitySchedule: parseJsonSafe(p.availability_schedule, {}),
    blackoutDates: parseJsonSafe(p.blackout_dates, []),
    compensationPreference: p.compensation_preference || 'paid',
    travelRadiusMiles: p.travel_radius_miles != null ? p.travel_radius_miles : null,
    references: parseJsonSafe(p.reference_list, []),
    reviewCount: stats.cnt || 0,
    avgRating: stats.avg ? Math.round(stats.avg * 10) / 10 : null,
    paypalConnected: !!p.paypal_email,
    createdAt: p.created_at,
  };
}

function serializeEquipment(e) {
  if (!e) return null;
  return {
    id: e.id,
    ownerProfileId: e.owner_profile_id,
    category: e.category,
    title: e.title,
    description: e.description,
    dailyRate: e.daily_rate,
    securityDeposit: e.security_deposit,
    photos: parseJsonSafe(e.photos, []),
    available: !!e.available,
    createdAt: e.created_at,
  };
}

function serializeBooking(b) {
  return {
    id: b.id,
    musicianProfileId: b.musician_profile_id,
    clientUserId: b.client_user_id,
    eventDate: b.event_date,
    eventTime: b.event_time,
    durationHours: b.duration_hours,
    location: b.location,
    offeredRate: b.offered_rate,
    status: b.status,
    isEmergency: !!b.is_emergency,
    isGroup: !!b.is_group,
    groupDetails: b.group_details,
    eventType: b.event_type,
    serviceFee: b.service_fee,
    total: b.total,
    counterRate: b.counter_rate,
    counterNote: b.counter_note,
    cancellationReason: b.cancellation_reason,
    noShowReport: b.no_show_report,
    noShowParty: b.no_show_party,
    paymentStatus: b.payment_status || 'none',
    createdAt: b.created_at,
    updatedAt: b.updated_at,
  };
}

function serializeJobPosting(j) {
  if (!j) return null;
  return {
    id: j.id,
    clientUserId: j.client_user_id,
    title: j.title,
    category: j.category,
    description: j.description,
    eventDate: j.event_date,
    eventTime: j.event_time,
    city: j.city,
    state: j.state,
    country: j.country,
    eventType: j.event_type,
    payRate: j.pay_rate,
    status: j.status,
    createdAt: j.created_at,
    updatedAt: j.updated_at,
  };
}

function serializeJobResponse(r) {
  if (!r) return null;
  return {
    id: r.id,
    jobPostingId: r.job_posting_id,
    musicianProfileId: r.musician_profile_id,
    message: r.message,
    status: r.status,
    createdAt: r.created_at,
  };
}

function serializeRental(r) {
  return {
    id: r.id,
    equipmentId: r.equipment_id,
    clientUserId: r.client_user_id,
    startDate: r.start_date,
    endDate: r.end_date,
    status: r.status,
    dailyRate: r.daily_rate,
    days: r.days,
    rentalFee: r.rental_fee,
    serviceFee: r.service_fee,
    deposit: r.deposit,
    total: r.total,
    paymentStatus: r.payment_status || 'none',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

module.exports = {
  SERVICE_FEE_RATE,
  requireAuth,
  requireRole,
  requireConsentCleared,
  notify,
  calcServiceFee,
  parseJsonSafe,
  musicianProfileForUser,
  equipmentOwnerProfileForUser,
  serializeMusicianProfile,
  serializeEquipment,
  serializeBooking,
  serializeRental,
  serializeJobPosting,
  serializeJobResponse,
};
