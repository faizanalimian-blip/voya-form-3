// Ticket order for the VOYAFORM 3rd Birthday Party page (12.12.2026). Build: 2026-11-30.
// Called by the page code of the party page when a logged-in member presses "Pay" in the <voyaform-birthday> element.
// It holds the tickets, creates the Wix Events order for the member and hands the payment id back to the page,
// which opens the site's card payment window. This file does not touch any other backend file.
import { Permissions, webMethod } from 'wix-web-module';
import { orders, ticketReservations } from '@wix/events';
import { auth } from '@wix/essentials';
import { currentMember } from 'wix-members-backend';

const EVENT_ID = 'f930488f-b6c5-4321-a7ca-189427e0294e';
const TICKET_ID = '90b5cc28-1cc7-43d9-a1b1-eb44bfe17726';
const MAX_PER_ORDER = 4;
const EVENT_PAGE = 'https://www.voyaform.com/event-details-registration/voyaform-3rd-birthday-party';

function clean(v, max) { return String(v || '').trim().slice(0, max); }

export const startTicketOrder = webMethod(Permissions.SiteMember, async (qty) => {
  const n = Math.max(1, Math.min(MAX_PER_ORDER, Math.floor(Number(qty)) || 1));

  let member = null;
  try { member = await currentMember.getMember({ fieldsets: ['FULL'] }); } catch (err) { member = null; }
  if (!member || !member.loginEmail) { return { ok: false, code: 'login', msg: 'Please log in first.' }; }
  const cd = member.contactDetails || {};
  const email = clean(member.loginEmail, 255);
  const firstName = clean(cd.firstName, 50) || clean((member.profile || {}).nickname, 50) || 'Guest';
  const lastName = clean(cd.lastName, 50) || '-';

  // 1. hold the tickets
  let reservationId = '';
  try {
    const createReservation = auth.elevate(ticketReservations.createTicketReservation);
    const res = await createReservation({ tickets: [{ ticketDefinitionId: TICKET_ID, quantity: n }] });
    const r = (res && res.ticketReservation) || res || {};
    reservationId = r._id || r.id || '';
  } catch (err) {
    console.error('birthdayTickets: reservation failed', err);
    return { ok: false, code: 'reserve', fallbackUrl: EVENT_PAGE, msg: 'We could not hold your tickets. They may be sold out, or try again in a moment.' };
  }
  if (!reservationId) { return { ok: false, code: 'reserve', fallbackUrl: EVENT_PAGE, msg: 'We could not hold your tickets. Please try again.' }; }

  // if anything below fails, the buyer can still finish on the standard Wix ticket form with the same held tickets
  const formUrl = EVENT_PAGE + '/ticket-form?reservationId=' + encodeURIComponent(reservationId);

  // 2. create the order for this member
  try {
    const checkout = auth.elevate(orders.checkout);
    const out = await checkout(EVENT_ID, {
      reservationId,
      memberId: member._id,
      buyer: { firstName, lastName, email },
      guests: [{ form: { inputValues: [
        { inputName: 'firstName', value: firstName },
        { inputName: 'lastName', value: lastName },
        { inputName: 'email', value: email }
      ] } }]
    });
    const order = out && out.order;
    if (!order) { return { ok: false, code: 'order', fallbackUrl: formUrl, msg: 'We could not start your order.' }; }
    const paymentId = order.snapshotId || order.paymentId || '';
    return {
      ok: true, qty: n, orderNumber: order.orderNumber || '', status: order.status || '',
      paymentId, fallbackUrl: paymentId ? '' : (out.orderPageUrl || EVENT_PAGE)
    };
  } catch (err) {
    console.error('birthdayTickets: checkout failed', err);
    return { ok: false, code: 'order', fallbackUrl: formUrl, msg: 'We could not start your order.' };
  }
});
