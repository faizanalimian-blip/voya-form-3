// ─────────────────────────────────────────────────────────────────────────────
// FILE: http-functions.js
// PURPOSE: HTTP endpoints Elavon redirects buyer back to after payment,
//          plus the eparagony.pl webhook that confirms fiscal receipts
//          and sends the customer + admin receipt emails, plus the new
//          server-to-server Elavon notification webhook (BLIK fix).
// ─────────────────────────────────────────────────────────────────────────────

import { ok, response, badRequest } from "wix-http-functions";
import {
  loadCredentials, getSessionRecord, patchSessionRecord, checkPaymentSession,
  checkTransactionHref, isElavonUrl, finalOutcome, submitFinal, submitPending,
  approveIfPaid, REASON
} from 'backend/elavonCore';
import wixData from 'wix-data';
import { getSecret } from 'wix-secrets-backend';
import { createHmac } from "crypto";  // Note: Wix Velo supports Node's crypto module
import { triggeredEmails } from "wix-crm-backend";
import { elevate } from "wix-auth";


// ─── Email template IDs (set up in Wix Triggered Emails dashboard) ────────────
const CUSTOMER_EMAIL_TEMPLATE_ID = 'customer';
const ADMIN_EMAIL_TEMPLATE_ID    = 'admin'; // re-enabled (was commented out as "not working"); a failure only logs, see sendReceiptEmails

 
// const ADMIN_EMAIL       = 'faizanalimian@gmail.com';               // ← testing
// const ADMIN_CONTACT_ID  = 'f3e7d9b7-9495-4d89-9f94-9bef3f170289';  // ← testing

// OFFICIAL (swap in when ready to go live):
const ADMIN_EMAIL      = 'hello@voyaform.com';
const ADMIN_CONTACT_ID = '8940063e-cc85-4fb6-b49b-69e72fd644d4';

// Who gets the admin "new order" notification: ONLY the developer, as admin
// (faizanalimian@gmail.com, contact verified in the CRM, SUBSCRIBED). NOT the
// studio (hello@voyaform.com / ADMIN_CONTACT_ID above): the client did not want
// this email, which is why it was switched off. Triggered emails go to CRM
// contact ids, so each person must exist as a contact in the site's CRM (Wix
// dashboard → Contacts) and must not be unsubscribed.
const ADMIN_NOTIFY_CONTACT_IDS = ['f3e7d9b7-9495-4d89-9f94-9bef3f170289'];
// ─────────────────────────────────────────────────────────────────────────────

// ─── Helper: format a date for email display ──────────────────────────────────
function formatDate(d) {
  const date = d instanceof Date ? d : new Date(d);
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

// ─── Send both receipt emails (customer + admin) ──────────────────────────────
// record       → the EparagonyReceipts item (has contactId, planName, amount, currency, email)
// documentUrl  → the CONFIRMED receipt link from the webhook payload
async function sendReceiptEmails(record, documentUrl) {
  const sharedVars = {
    planName:   record.planName || '',
    amount:     String(record.amount || ''),
    currency:   record.currency || '',
    receiptUrl: documentUrl || record.documentPublicUrl || '',
    orderDate:  formatDate(record.issuedAt || new Date())
  };

  const elevatedEmailContact = elevate(triggeredEmails.emailContact);

  // ── Customer receipt email ────────────────────────────────────────────────
  try {
    if (!record.contactId) {
      console.warn('sendReceiptEmails: no contactId on record — skipping customer email');
    } else {
      await elevatedEmailContact(CUSTOMER_EMAIL_TEMPLATE_ID, record.contactId, {
        variables: sharedVars
      });
      console.log('Customer receipt email sent to contactId:', record.contactId);
    }
  } catch (err) {
    console.error('Failed to send customer receipt email:', err.message);
  }

  // ── Admin notification email ──────────────────────────────────────────────
  // One try/catch PER recipient: a bad or unsubscribed contact must not stop
  // the others, and none of it may break the receipt flow.
  for (const adminContactId of ADMIN_NOTIFY_CONTACT_IDS) {
    try {
      await elevatedEmailContact(ADMIN_EMAIL_TEMPLATE_ID, adminContactId, {
        variables: { ...sharedVars, email: record.email || '' }
      });
      console.log('Admin notification email sent to contactId:', adminContactId);
    } catch (err) {
      console.error('Failed to send admin notification email to contactId', adminContactId, ':', err.message);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT: post_eparagonyWebhook
// URL: https://www.voyaform.com/_functions/eparagonyWebhook
// WHEN: eparagony.pl sends this after fiscal receipt is CONFIRMED / ERROR
// ─────────────────────────────────────────────────────────────────────────────
export async function post_eparagonyWebhook(request) {
  try {
    const rawBody = await request.body.text();  // raw text needed for HMAC check
    const signature = request.headers['x-signature'];

    if (!signature) {
      console.error('eparagonyWebhook: missing X-Signature header');
      return badRequest();
    }

    // ── Verify HMAC signature ─────────────────────────────────────────────────
    const webhookSecret = await getSecret('eparagony_webhook_secret');
    const expectedSignature = createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (signature !== expectedSignature) {
      console.error('eparagonyWebhook: signature mismatch — possible forged request');
      return badRequest();
    }

    /** @type {any} */
    const payload = JSON.parse(rawBody);

    console.log('eparagonyWebhook received:', {
      status: payload.status,
      documentType: payload.documentType,
      orderId: payload.orderId,
      documentUrl: payload.documentUrl
    });

    // ── Handle receipt statuses ─────────────────────────────────────────────────
    if (payload.status === 'CONFIRMED') {
      // ✅ Fiscal receipt successfully registered
      // payload.documentUrl → public link to the e-receipt
      // payload.orderId     → our wixTxId (matches order._id from events.js)
      console.log('Receipt CONFIRMED:', payload.documentUrl);

      // Update our EparagonyReceipts record: PENDING → CONFIRMED
      try {
        const result = await wixData.query('EparagonyReceipts')
          .eq('wixTxId', payload.orderId)
          .find({ suppressAuth: true });

        if (result.items.length > 0) {
          const record = result.items[0];
          await wixData.update('EparagonyReceipts', {
            ...record,
            status: 'CONFIRMED',
            documentPublicUrl: payload.documentUrl,
            confirmedAt: new Date()
          }, { suppressAuth: true });
          console.log('EparagonyReceipts record updated to CONFIRMED');

          // Send customer + admin emails now that the receipt is confirmed
          await sendReceiptEmails(record, payload.documentUrl);

        } else {
          console.warn('No EparagonyReceipts record found for orderId:', payload.orderId);
        }
      } catch (err) {
        console.error('Failed to update EparagonyReceipts record:', err);
      }

    } else if (payload.status === 'READY') {
      // Paper receipt printed successfully (only relevant if print:true was sent)
      console.log('Receipt printed (paper):', payload.orderId);

    } else if (payload.status === 'ERROR') {
      // ❌ Fiscalization failed — needs manual attention
      console.error('Receipt ERROR for order:', payload.orderId, payload);

      // Mark record as ERROR for visibility
      try {
        const result = await wixData.query('EparagonyReceipts')
          .eq('wixTxId', payload.orderId)
          .find({ suppressAuth: true });

        if (result.items.length > 0) {
          const record = result.items[0];
          await wixData.update('EparagonyReceipts', {
            ...record,
            status: 'ERROR'
          }, { suppressAuth: true });
        }
      } catch (err) {
        console.error('Failed to mark EparagonyReceipts record as ERROR:', err);
      }
    }

    return ok();

  } catch (err) {
    console.error('eparagonyWebhook unhandled error:', err);
    return badRequest();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ELAVON PAYMENT ENDPOINTS (rewritten Dec 2026 — client review points 3, 4, 5, 6)
// All payment checks live in elavonCore.js; these endpoints only route.
//   get_elavonReturn       buyer comes back from the Elavon payment page
//   get_elavonCancel       buyer pressed cancel on the Elavon payment page
//   get_elavonStatus       polled by the "payment being confirmed" page
//   post_elavonNotification Elavon's server-to-server webhook
// ─────────────────────────────────────────────────────────────────────────────

// ─── Fallback redirect URLs (used if the ElavonSessions record is missing) ────
const FALLBACK_SUCCESS = "https://www.voyaform.com/thank-you-page";
const FALLBACK_ERROR   = "https://www.voyaform.com/pricing";
const FALLBACK_CANCEL  = "https://www.voyaform.com/pricing";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;   // Wix transaction ids and Elavon session ids

function redirectTo(url) {
  return response({ status: 302, headers: { "Location": url, "Cache-Control": "no-store" } });
}

function jsonResponse(status, obj) {
  return response({ status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(obj) });
}

function getUrls(record) {
  return {
    successUrl: record?.successUrl || FALLBACK_SUCCESS,
    errorUrl:   record?.errorUrl   || FALLBACK_ERROR,
    cancelUrl:  record?.cancelUrl  || FALLBACK_CANCEL,
    pendingUrl: record?.pendingUrl || FALLBACK_SUCCESS
  };
}

// Where to send a buyer whose payment already has a final outcome in Wix.
function urlForOutcome(outcome, urls) {
  if (outcome === 'APPROVED') return urls.successUrl;
  if (outcome === 'CANCELED') return urls.cancelUrl;
  return urls.errorUrl;
}

// ─── "Payment being confirmed" page (point 3c) ───────────────────────────────
// Shown instead of a silent redirect while Elavon still says pending (BLIK
// waiting for the bank app). It asks our own get_elavonStatus every 3 s, which
// re-checks Elavon and approves the order the moment the bank confirms, then
// sends the buyer to the Wix thank-you page. Plain HTML from this backend
// file: no site page is changed.
function pendingPage(wixTxId, sessionId) {
  const statusUrl = `/_functions/elavonStatus?wixTx=${encodeURIComponent(wixTxId)}` +
    (sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : '');
  const html = `<!DOCTYPE html>
<html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>VOYAFORM</title>
<style>
 body{margin:0;font-family:Helvetica,Arial,sans-serif;background:#f7f5f2;color:#222;display:flex;min-height:100vh;align-items:center;justify-content:center}
 .box{max-width:440px;padding:32px 24px;text-align:center}
 .spin{width:36px;height:36px;margin:0 auto 24px;border:3px solid #ddd;border-top-color:#222;border-radius:50%;animation:s 1s linear infinite}
 @keyframes s{to{transform:rotate(360deg)}}
 h1{font-size:20px;font-weight:600;margin:0 0 12px} p{font-size:15px;line-height:1.5;margin:0 0 10px}
 .en{color:#666} .warn{font-weight:600} a.btn{display:inline-block;margin-top:16px;padding:12px 24px;background:#222;color:#fff;text-decoration:none;border-radius:4px}
 .hide{display:none}
</style></head><body><div class="box">
 <div id="wait">
  <div class="spin"></div>
  <h1>Potwierdzamy Twoją płatność</h1>
  <p>Może to potrwać kilka minut (np. przy BLIK). Nie zamykaj tej strony.</p>
  <p class="warn">Nie płać ponownie.</p>
  <p class="en">We are confirming your payment. This can take a few minutes (e.g. BLIK). Please keep this page open and do not pay again.</p>
 </div>
 <div id="late" class="hide">
  <h1>Bank jeszcze nie potwierdził płatności</h1>
  <p>Jeśli zapłaciłeś/aś, płatność zostanie potwierdzona automatycznie i otrzymasz e-mail. <b>Nie płać ponownie.</b></p>
  <p class="en">Your bank has not confirmed the payment yet. If you paid, it will be confirmed automatically and you will get an email. Please do not pay again.</p>
  <a class="btn" id="go" href="#">Dalej / Continue</a>
 </div>
</div>
<script>
(function(){
 var statusUrl=${JSON.stringify(statusUrl)}, tries=0, MAX=60;
 function late(next){document.getElementById('wait').className='hide';document.getElementById('late').className='';if(next){document.getElementById('go').href=next;}}
 function tick(){
  tries++;
  fetch(statusUrl,{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
   if(d && d.next && (d.state==='APPROVED'||d.state==='DECLINED'||d.state==='CANCELED'||d.state==='ERROR')){window.location.replace(d.next);return;}
   if(tries>=MAX){late(d && d.pendingUrl);return;}
   setTimeout(tick,3000);
  }).catch(function(){ if(tries>=MAX){late();} else {setTimeout(tick,5000);} });
 }
 setTimeout(tick,2000);
})();
</script></body></html>`;
  return response({ status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }, body: html });
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT 1: get_elavonReturn
// URL: /_functions/elavonReturn?wixTx=...&sessionId=...
// ─────────────────────────────────────────────────────────────────────────────
export async function get_elavonReturn(request) {
  const t0 = Date.now();
  const wixTxId = request.query.wixTx;
  console.log("elavonReturn hit — wixTx:", wixTxId, "sessionId:", request.query.sessionId);

  if (!wixTxId || !ID_PATTERN.test(wixTxId)) {
    console.error("elavonReturn: missing or invalid wixTx");
    return redirectTo(FALLBACK_ERROR);
  }

  const [record, creds] = await Promise.all([getSessionRecord(wixTxId), loadCredentials()]);
  const urls = getUrls(record);
  const tRecord = Date.now() - t0;

  // Already decided (by the webhook, the poll or an earlier return)?
  const already = await finalOutcome(wixTxId, record);
  if (already) {
    console.log("elavonReturn: already final —", already);
    return redirectTo(urlForOutcome(already, urls));
  }

  const qSession = ID_PATTERN.test(request.query.sessionId || '') ? request.query.sessionId : '';
  const sessionId = qSession || record?.elavonSessionId || '';
  const log = (state, extra = {}) => patchSessionRecord(wixTxId, {
    lastReturnAt: new Date().toISOString(), lastReturnState: state,
    lastReturnMs: Date.now() - t0, lastReturnTimings: JSON.stringify({ recordAndSecretsMs: tRecord, ...extra })
  });

  if (!sessionId) {
    // Can't check anything. Report nothing to Wix (a wrong "failed" could
    // block a real payment the webhook confirms later); the status page keeps
    // checking via the stored session id, if one appears.
    console.error("elavonReturn: no sessionId in URL or record — cannot verify");
    await log('NO_SESSION_ID');
    return pendingPage(wixTxId, '');
  }

  try {
    const tCheck = Date.now();
    const check = await checkPaymentSession({ creds, sessionId, expectedWixTxId: wixTxId });
    const checkMs = Date.now() - tCheck;
    console.log("elavonReturn: state", check.state, check.reason || '', "tx.state:", check.tx?.state);

    if (check.state === 'APPROVED') {
      const tSubmit = Date.now();
      await submitFinal({ wixTxId, outcome: 'APPROVED', pluginTransactionId: check.tx.id, via: 'return' });
      await log('APPROVED', { elavonChecksMs: checkMs, submitMs: Date.now() - tSubmit });
      return redirectTo(urls.successUrl);
    }

    if (check.state === 'PENDING' || check.state === 'NO_TRANSACTION' || check.state === 'OTHER') {
      // BLIK waiting for the bank app, or the session has no payment yet (seen
      // on 10.12 in the Fit by Wix app). Never report "failed" here: show the
      // waiting page, which approves the order as soon as Elavon confirms.
      if (check.state === 'PENDING') {
        await submitPending({ wixTxId, pluginTransactionId: check.tx.id, record });
      }
      await log(check.state, { elavonChecksMs: checkMs });
      return pendingPage(wixTxId, sessionId);
    }

    if (check.state === 'DECLINED') {
      await submitFinal({
        wixTxId, outcome: 'DECLINED', pluginTransactionId: check.tx.id, via: 'return',
        reasonCode: REASON.DECLINED,
        errorCode: check.tx.failures?.[0]?.code || 'DECLINED',
        errorMessage: check.tx.failures?.[0]?.description || 'Payment declined'
      });
      await log('DECLINED', { elavonChecksMs: checkMs });
      return redirectTo(urls.errorUrl);
    }

    // MISMATCH / NOT_OURS / BAD_INPUT: someone is using a session that does not
    // belong to this payment, or the amount differs. Never approve; tell no one
    // "paid". The buyer goes back to the error page.
    console.error("elavonReturn: REFUSED —", check.state, check.reason);
    await log(`REFUSED_${check.state}`, { reason: check.reason });
    return redirectTo(urls.errorUrl);

  } catch (err) {
    console.error("get_elavonReturn error:", err);
    await log('ERROR', { error: String(err?.message || err).slice(0, 200) });
    // Unknown state: the waiting page keeps checking instead of failing the order.
    return pendingPage(wixTxId, sessionId);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT 2: get_elavonCancel
// URL: /_functions/elavonCancel?wixTx=...
// Before reporting "buyer cancelled", checks Elavon: if the payment actually
// went through (or is pending), it is approved / waited for instead.
// ─────────────────────────────────────────────────────────────────────────────
export async function get_elavonCancel(request) {
  const wixTxId = request.query.wixTx;
  console.log("elavonCancel hit — wixTx:", wixTxId);

  if (!wixTxId || !ID_PATTERN.test(wixTxId)) {
    console.error("elavonCancel: missing or invalid wixTx");
    return redirectTo(FALLBACK_CANCEL);
  }

  const record = await getSessionRecord(wixTxId);
  const urls   = getUrls(record);

  const already = await finalOutcome(wixTxId, record);
  if (already) return redirectTo(urlForOutcome(already, urls));

  const qSession  = ID_PATTERN.test(request.query.sessionId || '') ? request.query.sessionId : '';
  const sessionId = qSession || record?.elavonSessionId || '';
  let state = 'NOT_CHECKED';

  try {
    if (sessionId) {
      const creds = await loadCredentials();
      const check = await checkPaymentSession({ creds, sessionId, expectedWixTxId: wixTxId });
      state = check.state;
      if (check.state === 'APPROVED') {
        await approveIfPaid(check, 'cancel-page');
        await patchSessionRecord(wixTxId, { cancelHitAt: new Date().toISOString(), cancelState: state });
        return redirectTo(urls.successUrl);
      }
      if (check.state === 'PENDING') {
        await patchSessionRecord(wixTxId, { cancelHitAt: new Date().toISOString(), cancelState: state });
        return pendingPage(wixTxId, sessionId);
      }
    }

    await submitFinal({
      wixTxId, outcome: 'CANCELED', pluginTransactionId: sessionId || 'canceled', via: 'cancel',
      reasonCode: REASON.BUYER_CANCELED, errorCode: 'BUYER_CANCELED', errorMessage: 'Buyer cancelled on the Elavon page'
    });
  } catch (err) {
    console.error("get_elavonCancel error:", err);
    state = `ERROR: ${String(err?.message || err).slice(0, 150)}`;
  }

  await patchSessionRecord(wixTxId, { cancelHitAt: new Date().toISOString(), cancelState: state });
  return redirectTo(urls.cancelUrl);
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT 3: get_elavonStatus   (used only by the waiting page above)
// URL: /_functions/elavonStatus?wixTx=...&sessionId=...
// Re-checks Elavon; approves (or reports a decline) once. Returns
// { state, next, pendingUrl }. Only ever reveals our own Wix redirect URLs.
// ─────────────────────────────────────────────────────────────────────────────
export async function get_elavonStatus(request) {
  const wixTxId = request.query.wixTx;
  if (!wixTxId || !ID_PATTERN.test(wixTxId)) return jsonResponse(400, { state: 'BAD_INPUT' });

  const record = await getSessionRecord(wixTxId);
  if (!record) return jsonResponse(404, { state: 'UNKNOWN' });
  const urls = getUrls(record);

  const already = await finalOutcome(wixTxId, record);
  if (already) return jsonResponse(200, { state: already, next: urlForOutcome(already, urls) });

  const qSession  = ID_PATTERN.test(request.query.sessionId || '') ? request.query.sessionId : '';
  const sessionId = qSession || record.elavonSessionId || '';
  if (!sessionId) return jsonResponse(200, { state: 'PENDING', pendingUrl: urls.pendingUrl });

  try {
    const creds = await loadCredentials();
    const check = await checkPaymentSession({ creds, sessionId, expectedWixTxId: wixTxId });

    if (check.state === 'APPROVED') {
      await approveIfPaid(check, 'status-page');
      return jsonResponse(200, { state: 'APPROVED', next: urls.successUrl });
    }
    if (check.state === 'DECLINED') {
      await submitFinal({
        wixTxId, outcome: 'DECLINED', pluginTransactionId: check.tx.id, via: 'status-page',
        reasonCode: REASON.DECLINED,
        errorCode: check.tx.failures?.[0]?.code || 'DECLINED',
        errorMessage: check.tx.failures?.[0]?.description || 'Payment declined'
      });
      return jsonResponse(200, { state: 'DECLINED', next: urls.errorUrl });
    }
    if (check.state === 'MISMATCH' || check.state === 'NOT_OURS' || check.state === 'BAD_INPUT') {
      return jsonResponse(200, { state: 'ERROR', next: urls.errorUrl });
    }
    return jsonResponse(200, { state: 'PENDING', pendingUrl: urls.pendingUrl });
  } catch (err) {
    console.error("get_elavonStatus error:", err);
    return jsonResponse(200, { state: 'PENDING', pendingUrl: urls.pendingUrl });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT 4: post_elavonNotification
// URL: https://www.voyaform.com/_functions/elavonNotification
// Elavon calls this server-to-server when a payment changes. The notification
// only says WHICH resource changed; we re-read it from Elavon ourselves (only
// on Elavon's own host) and approve only if Elavon says approved.
//
// Dec 2026 fixes:
//   - handles "paymentSession" notifications (they carry our reference) and
//     "transaction" notifications via the transaction's payment session
//     (before, only transactions were read and they never had our reference,
//     so this webhook never confirmed anything — client review point 3a)
//   - always answers 201, which Elavon expects (it retries anything else and
//     after 4 failed tries switches the webhook off)
//   - never calls a URL outside Elavon's host with our login
//   - approvals only; declines are reported by the return page
//   - every call is logged to ElavonPollLog (source "webhook"), so it is
//     visible whether Elavon is actually calling us
// ─────────────────────────────────────────────────────────────────────────────
const CREATED = () => response({ status: 201, headers: { "Content-Type": "application/json" }, body: "{}" });

export async function post_elavonNotification(request) {
  const receivedAt = new Date();
  let notification = {};
  const result = { outcome: 'IGNORED', reason: '' };

  try {
    notification = await request.body.json();
    const n = /** @type {any} */ (notification);
    console.log("elavonNotification received:", { eventType: n.eventType, resourceType: n.resourceType, resource: n.resource });

    const creds = await loadCredentials();
    if (!n.resource || !isElavonUrl(n.resource, creds.baseUrl)) {
      result.outcome = 'REFUSED';
      result.reason = 'resource is not an Elavon URL';
    } else if (n.resourceType === 'paymentSession' || n.resourceType === 'transaction') {
      const check = n.resourceType === 'paymentSession'
        ? await checkPaymentSession({ creds, sessionHref: n.resource })
        : await checkTransactionHref({ creds, transactionHref: n.resource });
      result.wixTxId = check.wixTxId || '';
      result.outcome = await approveIfPaid(check, 'webhook');
      if (result.outcome === 'ALREADY_PROCESSED') {
        const prior = await finalOutcome(check.wixTxId, null);
        if (prior && prior !== 'APPROVED') {
          // Elavon says paid but Wix was already told declined/cancelled:
          // needs a person (refund in Elavon, or mark the order paid in Wix).
          result.outcome = 'PAID_BUT_WIX_SAYS_' + prior;
        }
      }
      result.reason = check.reason || '';
    }
  } catch (err) {
    console.error("post_elavonNotification error:", err);
    result.outcome = 'ERROR';
    result.reason = String(err?.message || err).slice(0, 300);
  }

  try {
    const n = /** @type {any} */ (notification);
    await wixData.insert("ElavonPollLog", {
      source:              'webhook',
      runAt:               receivedAt.toISOString(),
      sinceTimestamp:      '',
      notificationsFound:  1,
      transactionsChecked: 1,
      processedCount:      result.outcome === 'APPROVED' ? 1 : 0,
      resultsJson:         JSON.stringify([{ notificationId: n.id, eventType: n.eventType, resourceType: n.resourceType, ...result }]),
      errorsJson:          '[]',
      hadErrors:           result.outcome === 'ERROR' || result.outcome.startsWith('PAID_BUT')
    }, { suppressAuth: true });
  } catch (err) {
    console.error("elavonNotification: log write failed (non-fatal):", err);
  }

  return CREATED();
}
