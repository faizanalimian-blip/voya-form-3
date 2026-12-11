/*
 * My VOYA · backend for the client account page. Reads the member's data; it can change only the member's own things: cancel their class, save their name and phone.
 * New, separate file. It does not touch the receipts automation or any other backend file.
 * One call, getMyVoya(), returns everything the <my-voya> element shows for the member who is logged in.
 * Every part is read on its own: if one part fails, the rest of the page still loads.
 */
import { Permissions, webMethod } from 'wix-web-module';
import { auth } from '@wix/essentials';
import { currentMember, members } from 'wix-members-backend';
import { extendedBookings, bookings } from '@wix/bookings';
import { orders as eventOrders, wixEventsV2 } from '@wix/events';
import { pools, balances } from '@wix/benefit-programs';
import { orders } from '@wix/pricing-plans';
import { rewards, customers } from '@wix/referral';

const SITE = 'https://www.voyaform.com';
const BADGES = {
  0: 'https://static.wixstatic.com/media/c0232c_987c01287a114068b822d6cf287045db~mv2.png/v1/fill/w_360,h_360,al_c,q_85/my-voya-starter.webp',
  1: 'https://static.wixstatic.com/media/c0232c_1e5e9309ff14432781f5ae04a906b456~mv2.png/v1/fill/w_360,h_360,al_c,q_85/my-voya-regular.webp',
  2: 'https://static.wixstatic.com/media/c0232c_1b72f1f95ea9454bb494ce536ac17482~mv2.png/v1/fill/w_360,h_360,al_c,q_85/my-voya-committed.webp',
  3: 'https://static.wixstatic.com/media/c0232c_9e703638327d41df9beaa5fc061677d6~mv2.png/v1/fill/w_360,h_360,al_c,q_85/my-voya-strong.webp',
  4: 'https://static.wixstatic.com/media/c0232c_c2d1863e0a7740fb9fa16590def91b14~mv2.png/v1/fill/w_360,h_360,al_c,q_85/my-voya-elite.webp',
  5: 'https://static.wixstatic.com/media/c0232c_916478fc0f7e484d809e3192cd3dee16~mv2.png/v1/fill/w_360,h_360,al_c,q_85/my-voya-master.webp',
  6: 'https://static.wixstatic.com/media/c0232c_0969b4243f654bb88889bb39fc82503a~mv2.png/v1/fill/w_360,h_360,al_c,q_85/my-voya-legend.webp'
};

const countBookings = auth.elevate(extendedBookings.countExtendedBookings);
const queryBookings = auth.elevate(extendedBookings.queryExtendedBookings);
const queryPools = auth.elevate(pools.queryPools);
const getBalance = auth.elevate(balances.getBalance);
const listOrders = auth.elevate(orders.managementListOrders);
const cancelBooking = auth.elevate(bookings.cancelBooking);
const listEventOrders = auth.elevate(eventOrders.listOrders);
const getEvent = auth.elevate(wixEventsV2.getEvent);
const CANCEL_HOURS = 12;

async function safe(label, fn, fallback) {
  try { return await fn(); } catch (e) { console.error('myVoya ' + label, e && e.message ? e.message : e); return fallback; }
}
function iso(v) { try { return v ? new Date(v).toISOString() : null; } catch (e) { return null; } }
function cleanTitle(t) { return String(t || 'Reformer class').replace(/^\s*\((EN|PL)\)\s*/i, '').trim(); }
function num(v) { const n = Number(v); return isFinite(n) ? n : null; }

async function readJourney(contactId, nowIso) {
  const past = { 'booking.contactDetails.contactId': contactId, 'booking.status': 'CONFIRMED', 'booking.endDate': { $lte: nowIso } };
  const [cnt, first] = await Promise.all([
    safe('count', () => countBookings({ filter: past }), null),
    safe('first', () => queryBookings({ filter: past, sort: [{ fieldName: 'booking.startDate', order: 'ASC' }], cursorPaging: { limit: 1 } }), null)
  ]);
  const fb = first && first.extendedBookings && first.extendedBookings[0] && first.extendedBookings[0].booking;
  return { total: cnt && typeof cnt.count === 'number' ? cnt.count : 0, firstClass: fb ? iso(fb.startDate) : null };
}

function toClass(b) {
  const ent = b.bookedEntity || {}, slot = ent.slot || {};
  const start = iso(b.startDate), end = iso(b.endDate);
  return {
    id: b._id || b.id || null,
    start: start,
    end: end,
    title: cleanTitle(ent.title),
    teacher: (slot.resource && slot.resource.name) || 'our team',
    minutes: start && end ? Math.round((new Date(end) - new Date(start)) / 60000) : 55,
    address: (slot.location && slot.location.formattedAddress) || ''
  };
}

/* The member's upcoming confirmed classes, soonest first. The first one is the "next class". */
async function readUpcoming(contactId, nowIso) {
  const res = await safe('upcoming', () => queryBookings({
    filter: { 'booking.contactDetails.contactId': contactId, 'booking.status': 'CONFIRMED', 'booking.startDate': { $gte: nowIso } },
    sort: [{ fieldName: 'booking.startDate', order: 'ASC' }],
    cursorPaging: { limit: 12 }
  }), null);
  return ((res && res.extendedBookings) || []).map((x) => x && x.booking).filter(Boolean).map(toClass);
}

/*
 * The member's passes that can still be used: running now (order ACTIVE) or bought with a later start date (order PENDING, start in the future).
 * A PENDING order whose start date has passed is an unfinished payment and is left out.
 */
function liveOrders(res) {
  const now = Date.now();
  return ((res && res.orders) || []).filter((o) => {
    if (!o || !o.endDate || new Date(o.endDate).getTime() <= now) { return false; }
    if (o.status === 'PENDING') { return !!o.startDate && new Date(o.startDate).getTime() > now; }
    return true;
  }).sort((a, b) => new Date(a.endDate) - new Date(b.endDate));
}

/*
 * Returns { pass, more }.
 * pass = the main pass: the running pass that still has classes; if there is none, the nearest pass that starts later.
 * more = the member's other passes that have classes left.
 * A pass with 0 classes left is hidden while another pass has classes (it comes back by itself when a cancelled class returns to it).
 * When the empty pass is the only one, it stays as the main pass.
 */
async function readPass(memberId) {
  const [ordRes, poolRes] = await Promise.all([
    safe('orders', () => listOrders({ buyerIds: [memberId], orderStatuses: ['ACTIVE', 'PENDING'] }), null),
    safe('pools', () => queryPools({ filter: { status: 'ACTIVE', 'beneficiary.memberId': memberId } }), null)
  ]);
  const list = liveOrders(ordRes).slice(0, 6);
  const poolList = (poolRes && poolRes.pools) || [];
  if (!list.length) { return { pass: null, more: [] }; }
  const now = Date.now();
  const items = await Promise.all(list.map(async (order) => {
    const pool = poolList.find((p) => p.program && p.program.externalId === order._id) || (list.length === 1 ? poolList.find((p) => p.displayName === order.planName) : null) || null;
    let left = null, total = null;
    if (pool) {
      const bal = await safe('balance', () => getBalance(pool._id), null);
      const amount = bal && (bal.amount || (bal.balance && bal.balance.amount));
      left = amount ? num(amount.available) : null;
      total = pool.details && pool.details.creditConfiguration ? num(pool.details.creditConfiguration.amount) : null;
    }
    return {
      name: order.planName || (pool && pool.displayName) || 'Your pass',
      left: left,
      total: total,
      startedAt: iso(order.startDate),
      validUntil: iso(order.endDate),
      future: !!order.startDate && new Date(order.startDate).getTime() > now
    };
  }));
  const usable = items.filter((i) => i.left == null || i.left > 0);
  if (!usable.length) { return { pass: items.find((i) => !i.future) || items[0], more: [] }; }
  const main = usable.find((i) => !i.future) || usable[0];
  return { pass: main, more: usable.filter((i) => i !== main) };
}

async function readReferral() {
  const [rc, rw] = await Promise.all([
    safe('referringCustomer', () => customers.generateReferringCustomerForContact('me'), null),
    safe('rewards', () => rewards.queryReferralRewards({}, { contactId: 'me' }), null)
  ]);
  const cust = rc && (rc.referringCustomer || rc);
  const code = cust && cust.referralCode;
  const list = ((rw && rw.referralRewards) || []).filter((r) => r && r.coupon && r.coupon.code).map((r) => ({
    code: r.coupon.code,
    status: r.coupon.status === 'ACTIVE' ? 'ACTIVE' : 'APPLIED',
    kind: r.rewardedReferredFriendId ? 'friend' : 'referrer'
  }));
  list.sort((a, b) => (a.status === 'ACTIVE' ? 0 : 1) - (b.status === 'ACTIVE' ? 0 : 1));
  return { link: code ? SITE + '/referral/' + code : '', rewards: list };
}

/* Event tickets of the member (for example the birthday party): paid or free orders for events that have not passed yet. */
async function readTickets(memberId) {
  const res = await safe('tickets', () => listEventOrders({ memberId: [memberId], status: ['PAID', 'FREE', 'OFFLINE_PENDING'], fieldset: ['TICKETS', 'DETAILS'], limit: 50 }), null);
  const list = ((res && res.orders) || []).filter((o) => o && !o.archived && o.eventId).slice(0, 12);
  if (!list.length) { return []; }
  const events = {};
  await Promise.all([...new Set(list.map((o) => o.eventId))].map(async (id) => {
    const ev = await safe('event', () => getEvent(id), null);
    events[id] = (ev && (ev.event || ev)) || null;
  }));
  const dayAgo = Date.now() - 86400000;
  return list.map((o) => {
    const e = events[o.eventId] || {};
    const start = e.dateAndTimeSettings && e.dateAndTimeSettings.startDate ? iso(e.dateAndTimeSettings.startDate) : null;
    return {
      name: e.title || 'VOYAFORM event',
      start: start,
      qty: num(o.ticketsQuantity) || (o.tickets ? o.tickets.length : 0) || 1,
      pdf: typeof o.ticketsPdf === 'string' && /^https:\/\//.test(o.ticketsPdf) ? o.ticketsPdf : ''
    };
  }).filter((t) => !t.start || new Date(t.start).getTime() > dayAgo)
    .sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')));
}

export const getMyVoya = webMethod(Permissions.SiteMember, async () => {
  const m = await safe('member', () => currentMember.getMember({ fieldsets: ['FULL'] }), null);
  if (!m || !m._id) { return { ok: false, reason: 'not-logged-in' }; }
  const nowIso = new Date().toISOString();
  const contactId = m.contactId || m._id;
  const c = m.contactDetails || m.contact || {};
  const [journey, nextClass, pass, referral, tickets] = await Promise.all([
    readJourney(contactId, nowIso),
    readUpcoming(contactId, nowIso),
    safe('pass', () => readPass(m._id), null),
    readReferral(),
    safe('tickets all', () => readTickets(m._id), [])
  ]);
  const first = c.firstName || (m.profile && m.profile.nickname) || 'there';
  return {
    ok: true,
    data: {
      now: nowIso,
      firstName: first,
      hello: journey.total === 0 ? 'welcome to VOYA' : (journey.total >= 100 ? 'our Legend' : ''),
      nextClass: (nextClass && nextClass[0]) || null,
      upcoming: nextClass || [],
      pass: pass && pass.pass && pass.pass.validUntil ? pass.pass : null,
      morePasses: (pass && pass.pass && pass.more) || [],
      journey: journey,
      referral: referral,
      profile: { first: c.firstName || '', last: c.lastName || '', phone: (c.phones && c.phones[0]) || '', email: m.loginEmail || '' },
      tickets: tickets || [],
      badges: BADGES
    }
  };
});

/*
 * Cancel one of the member's own upcoming classes from the My VOYA button.
 * Only the member's own confirmed booking, and only up to 12 hours before the class (same rule as the studio policy).
 * A class booked with a pass goes back to the pass.
 */
export const cancelMyBooking = webMethod(Permissions.SiteMember, async (bookingId) => {
  const m = await safe('member', () => currentMember.getMember(), null);
  if (!m || !m._id) { return { ok: false, reason: 'not-logged-in' }; }
  if (!bookingId || typeof bookingId !== 'string') { return { ok: false, reason: 'not-found' }; }
  const contactId = m.contactId || m._id;
  // the member's own upcoming confirmed booking with this id, or null
  const findOwn = async () => {
    const res = await safe('own bookings', () => queryBookings({
      filter: { 'booking.contactDetails.contactId': contactId, 'booking.status': 'CONFIRMED', 'booking.startDate': { $gte: new Date().toISOString() } },
      sort: [{ fieldName: 'booking.startDate', order: 'ASC' }],
      cursorPaging: { limit: 50 }
    }), null);
    if (!res) { return undefined; }
    return ((res.extendedBookings) || []).map((x) => x && x.booking).find((b) => b && (b._id || b.id) === bookingId) || null;
  };
  const hit = await findOwn();
  if (!hit) { return { ok: false, reason: 'not-found' }; }
  if (new Date(hit.startDate).getTime() - Date.now() < CANCEL_HOURS * 3600000) { return { ok: false, reason: 'too-late' }; }
  // Two cancellations in a row give credits back to the same pass, and the second one can be refused while the first is
  // still being written. So: try, and if it is refused, wait a moment, read the booking again and try once more.
  let revision = hit.revision, detail = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await cancelBooking(bookingId, {
        revision: revision,
        flowControlSettings: { withRefund: true },
        participantNotification: { notifyParticipants: true }
      });
      return { ok: true };
    } catch (e) {
      detail = String(e && e.message ? e.message : e).slice(0, 300);
      console.error('myVoya cancel, attempt ' + attempt, detail);
    }
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const again = await findOwn();
    if (again === null) { return { ok: true }; }
    if (again) { revision = again.revision; }
  }
  return { ok: false, reason: 'error', detail: detail };
});

/*
 * Dates and remaining classes of the member's passes that can still be used (running now, or bought with a later start date). Read only.
 * Used on the booking form to tell the client why no pass can pay for the chosen class:
 * the pass ends before the class, starts after it, the class falls between two passes, or the pass has no classes left.
 * left = classes left on the pass (a booked class is already taken off); null when it could not be read.
 */
export const getMyPassWindow = webMethod(Permissions.SiteMember, async () => {
  const m = await safe('member', () => currentMember.getMember(), null);
  if (!m || !m._id) { return { ok: false }; }
  const [res, poolRes] = await Promise.all([
    safe('pass window', () => listOrders({ buyerIds: [m._id], orderStatuses: ['ACTIVE', 'PENDING'] }), null),
    safe('pass window pools', () => queryPools({ filter: { status: 'ACTIVE', 'beneficiary.memberId': m._id } }), null)
  ]);
  if (!res) { return { ok: false }; }
  const now = Date.now();
  const list = (res.orders || []).filter((o) => o && (o.status !== 'PENDING' || (o.startDate && new Date(o.startDate).getTime() > now)));
  const poolList = (poolRes && poolRes.pools) || [];
  const dated = list.filter((o) => o && o.endDate).slice(0, 6);
  const passes = await Promise.all(dated.map(async (o) => {
    const pool = poolList.find((p) => p.program && p.program.externalId === o._id) || null;
    let left = null;
    if (pool) {
      const bal = await safe('pass window balance', () => getBalance(pool._id), null);
      const amount = bal && (bal.amount || (bal.balance && bal.balance.amount));
      left = amount ? num(amount.available) : null;
    }
    return { name: o.planName || 'Your pass', from: iso(o.startDate), until: iso(o.endDate), left: left };
  }));
  return {
    ok: true,
    at: new Date().toISOString(),
    open: list.some((o) => o && !o.endDate),
    passes: passes
  };
});

/*
 * Saves the member's own name and phone from the My VOYA profile card. Nothing else on the member is touched.
 * The login email is not changed here (the client writes to hello@voyaform.com), the password goes through Wix's own "set password" email.
 */
export const updateMyProfile = webMethod(Permissions.SiteMember, async (input) => {
  const m = await safe('member', () => currentMember.getMember({ fieldsets: ['FULL'] }), null);
  if (!m || !m._id) { return { ok: false, reason: 'not-logged-in' }; }
  const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
  const c = m.contactDetails || {};
  const first = text(input && input.first, 50), last = text(input && input.last, 50), phone = text(input && input.phone, 20);
  if (!first) { return { ok: false, reason: 'name' }; }
  const current = (c.phones && c.phones[0]) || '';
  const details = { firstName: first, lastName: last };
  if (phone !== current) {
    if (phone && !/^\+?[\d ()-]{6,20}$/.test(phone)) { return { ok: false, reason: 'phone' }; }
    details.phones = phone ? [phone] : [];
  }
  try {
    await members.updateMember(m._id, { contactDetails: details });
    return { ok: true };
  } catch (e) {
    console.error('myVoya profile', e && e.message ? e.message : e);
    return { ok: false, reason: 'error' };
  }
});
