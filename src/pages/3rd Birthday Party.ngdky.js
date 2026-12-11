// Page code for the VOYAFORM 3rd Birthday Party page (12.12.2026). Build: 2026-11-30.
// The page holds one custom element <voyaform-birthday> (public/custom-elements/voyaform-birthday.js).
// This code tells the element whether the visitor is logged in, opens the site's log in / sign up window,
// and on "Pay" creates the ticket order (backend/birthdayTickets.web.js) and opens the card payment window.
// If the short way fails at any step, the buyer is sent to the standard Wix ticket page instead, so no sale is lost.
import { authentication, currentMember } from 'wix-members-frontend';
import wixPayFrontend from 'wix-pay-frontend';
import wixLocationFrontend from 'wix-location-frontend';
import { startTicketOrder } from 'backend/birthdayTickets.web';

const ELEMENT_ID = '#voyaBirthday';
const EVENT_PAGE = 'https://www.voyaform.com/event-details-registration/voyaform-3rd-birthday-party';
let resultCount = 0;

$w.onReady(function () {
  const el = $w(ELEMENT_ID);

  async function pushMember() {
    let info = { in: false, email: '' };
    try {
      if (authentication.loggedIn()) {
        const m = await currentMember.getMember();
        info = { in: true, email: (m && m.loginEmail) || '' };
      }
    } catch (err) { /* stays logged out */ }
    el.setAttribute('member', JSON.stringify(info));
  }

  function result(ok, msg) {
    resultCount += 1;
    el.setAttribute('ticket-result', JSON.stringify({ ok: ok, msg: msg, n: resultCount }));
  }

  pushMember();
  authentication.onLogin(() => { pushMember(); });
  authentication.onLogout(() => { pushMember(); });

  el.on('voya-ticket', async (event) => {
    const d = (event && event.detail) || {};
    if (d.action === 'login' || d.action === 'signup') {
      try { await authentication.promptLogin({ mode: d.action === 'signup' ? 'signup' : 'login', modal: true }); } catch (err) { /* window closed */ }
      await pushMember();
      return;
    }
    if (d.action !== 'pay') { return; }
    if (!authentication.loggedIn()) { await pushMember(); result(false, 'Please log in first.'); return; }

    let r = null;
    try { r = await startTicketOrder(d.qty); } catch (err) { r = null; }
    if (!r) { result(false, 'Taking you to the ticket page...'); wixLocationFrontend.to(EVENT_PAGE); return; }
    if (!r.ok) {
      if (r.code === 'order' && r.fallbackUrl) { result(false, 'Taking you to the ticket page...'); wixLocationFrontend.to(r.fallbackUrl); return; }
      result(false, r.msg || 'Something went wrong. Please try again.');
      return;
    }
    if (r.status === 'FREE' || r.status === 'PAID') { result(true, 'You are in! Your tickets are on their way to your email.'); return; }
    if (!r.paymentId) { result(false, 'Taking you to the ticket page...'); wixLocationFrontend.to(r.fallbackUrl || EVENT_PAGE); return; }

    try {
      const pay = await wixPayFrontend.startPayment(r.paymentId, { showThankYouPage: false });
      const s = (pay && pay.status) || '';
      if (s === 'Successful') { result(true, 'You are in! Your tickets are on their way to your email.'); }
      else if (s === 'Pending') { result(true, 'Payment is being processed. Your tickets will arrive by email once it goes through.'); }
      else if (s === 'Cancelled') { result(false, 'Payment was not finished. Your tickets are not booked yet, press Pay to try again.'); }
      else { result(false, 'The payment did not go through. Please try again.'); }
    } catch (err) {
      result(false, 'Taking you to the ticket page...');
      wixLocationFrontend.to(EVENT_PAGE);
    }
  });
});
