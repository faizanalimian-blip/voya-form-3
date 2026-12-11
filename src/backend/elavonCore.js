// ─────────────────────────────────────────────────────────────────────────────
// FILE: backend/elavonCore.js   (Dec 2026)
// PURPOSE: ONE place that decides whether an Elavon payment is approved and
// tells Wix about it. Used by every confirmation path:
//   - get_elavonReturn      (buyer comes back from Elavon)      http-functions.js
//   - get_elavonStatus      (the "payment being confirmed" page) http-functions.js
//   - post_elavonNotification (Elavon's server-to-server webhook) http-functions.js
//   - runElavonPoll         (hourly backup job)                  elavonPollJob.js
//
// Rules every path now follows (client review 11 Dec 2026, points 3, 5, 6):
//   1. Only Elavon's own API host is ever called with our Elavon login. A URL
//      from a notification or a session is checked against elavon_base_url
//      first (a forged notification could otherwise make us send the login to
//      any server).
//   2. A session only counts for the Wix payment it was created for: the
//      session's customReference must equal the Wix transaction id, and the
//      amount/currency Elavon charged must equal what we stored when the
//      payment started.
//   3. The final outcome (approved / declined / cancelled) is sent to Wix at
//      most ONCE per payment. An atomic lock (ReceiptLocks item with
//      _id "elavon-final:<wixTxId>") is claimed before submitEvent, so the
//      return page, the status page, the webhook and the poll can never all
//      submit it, and Wix never gets two contradicting outcomes.
//   4. Webhook and poll only ever submit APPROVALS. A declined attempt on the
//      Elavon page can still be retried there by the buyer, so a decline is
//      only reported from the return page, when the buyer is done.
//
// Plain backend .js file: NOT callable from the browser.
// ─────────────────────────────────────────────────────────────────────────────

import { getSecret } from 'wix-secrets-backend';
import wixData from 'wix-data';
import wixPaymentProviderBackend from 'wix-payment-provider-backend';

export const SESSIONS_COLLECTION = 'ElavonSessions';
const LOCKS_COLLECTION = 'ReceiptLocks';   // existing collection, _id is the lock key
const FINAL_LOCK_PREFIX = 'elavon-final:';

// Wix payment-provider reason codes (Wix docs, "reason codes"):
//   none = approved, 5005 = pending, 3000 = general decline,
//   3030 = buyer cancelled / abandoned, 3035 = transaction expired, 6000 = general error
export const REASON = { PENDING: 5005, DECLINED: 3000, BUYER_CANCELED: 3030, EXPIRED: 3035, GENERAL_ERROR: 6000 };

// ─── Credentials / HTTP ──────────────────────────────────────────────────────
export async function loadCredentials() {
  const [baseUrl, username, secret] = await Promise.all([
    getSecret('elavon_base_url'),
    getSecret('elavon_username'),
    getSecret('elavon_secret')
  ]);
  return { baseUrl: String(baseUrl || '').replace(/\/+$/, ''), username, secret };
}

export function makeHeaders(username, secret) {
  const encoded = Buffer.from(`${username}:${secret}`).toString('base64');
  return {
    'Authorization': `Basic ${encoded}`,
    'Content-Type':  'application/json',
    'Accept':        'application/json;charset=UTF-8'
  };
}

// True only for an https URL on the same host as our Elavon API base URL.
export function isElavonUrl(href, baseUrl) {
  try {
    const u = new URL(String(href));
    const b = new URL(String(baseUrl));
    return u.protocol === 'https:' && u.host === b.host;
  } catch (err) {
    return false;
  }
}

// GET an Elavon resource. Refuses any URL that is not on Elavon's host.
export async function elavonGet(href, creds) {
  if (!isElavonUrl(href, creds.baseUrl)) {
    throw new Error(`refused to call a non-Elavon URL: ${String(href).slice(0, 120)}`);
  }
  const res = await fetch(href, { method: 'GET', headers: makeHeaders(creds.username, creds.secret) });
  if (!res.ok) {
    const err = new Error(`Elavon GET failed: HTTP ${res.status}`);
    // @ts-ignore
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Builds the payment-session URL from an id; null if the id looks wrong.
export function sessionUrlFromId(baseUrl, sessionId) {
  const id = String(sessionId || '');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return null;
  return `${baseUrl}/payment-sessions/${id}`;
}

// ─── ElavonSessions (Admin-only collection: always suppressAuth) ─────────────
export async function getSessionRecord(wixTxId) {
  if (!wixTxId) return null;
  try {
    const result = await wixData.query(SESSIONS_COLLECTION).eq('wixTxId', wixTxId).find({ suppressAuth: true });
    return result.items.length > 0 ? result.items[0] : null;
  } catch (err) {
    console.error('ElavonSessions lookup failed:', err);
    return null;
  }
}

// Best effort: adds diagnostic fields to the session record. Never throws.
export async function patchSessionRecord(wixTxId, patch) {
  try {
    const record = await getSessionRecord(wixTxId);
    if (!record) return;
    await wixData.update(SESSIONS_COLLECTION, { ...record, ...patch }, { suppressAuth: true });
  } catch (err) {
    console.error('ElavonSessions update failed (non-fatal):', err);
  }
}

// ─── Pure checks (tested offline) ────────────────────────────────────────────
export function classifyTransaction(tx) {
  if (!tx) return 'NO_TRANSACTION';
  if (tx.isAuthorized && ['authorized', 'captured', 'settled'].includes(tx.state)) return 'APPROVED';
  if (tx.state === 'authorizationPending') return 'PENDING';
  if (tx.state === 'declined') return 'DECLINED';
  return 'OTHER';
}

// Does this Elavon session + transaction really belong to this Wix payment?
// record = our ElavonSessions row (amount/currency stored since Dec 2026;
// older rows have none, so the amount check is skipped for them).
export function verifyMatch({ wixTxId, session, tx, record }) {
  if (!session || session.customReference !== wixTxId) {
    return { ok: false, reason: `session reference ${session?.customReference || '(none)'} does not match payment ${wixTxId}` };
  }
  if (record && record.amount != null && record.amount !== '' && tx) {
    const want = parseFloat(record.amount);
    const got  = parseFloat(tx.total?.amount);
    if (!Number.isFinite(got) || Math.abs(want - got) > 0.005) {
      return { ok: false, reason: `amount mismatch: expected ${record.amount}, Elavon has ${tx.total?.amount}` };
    }
    const wantCur = String(record.currency || '').toUpperCase();
    const gotCur  = String(tx.total?.currencyCode || '').toUpperCase();
    if (wantCur && gotCur && wantCur !== gotCur) {
      return { ok: false, reason: `currency mismatch: expected ${wantCur}, Elavon has ${gotCur}` };
    }
  }
  return { ok: true, reason: '' };
}

// ─── Check one payment session end to end ────────────────────────────────────
// Give either sessionHref (from a notification) or sessionId (from the return
// URL). expectedWixTxId: when known (return / status page), the session must
// belong to it. Returns:
//   { state, wixTxId, session, tx, record, reason }
//   state: APPROVED | PENDING | DECLINED | OTHER | NO_TRANSACTION
//          | NOT_OURS (no customReference) | MISMATCH | BAD_INPUT
export async function checkPaymentSession({ creds, sessionHref, sessionId, expectedWixTxId }) {
  const href = sessionHref || sessionUrlFromId(creds.baseUrl, sessionId);
  if (!href) return { state: 'BAD_INPUT', reason: 'no valid session id' };

  /** @type {any} */
  const session = await elavonGet(href, creds);
  const wixTxId = session.customReference || '';
  if (!wixTxId) return { state: 'NOT_OURS', session, reason: 'session has no customReference' };
  if (expectedWixTxId && wixTxId !== expectedWixTxId) {
    return { state: 'MISMATCH', wixTxId: expectedWixTxId, session, reason: `session belongs to ${wixTxId}, not ${expectedWixTxId}` };
  }

  const record = await getSessionRecord(wixTxId);
  if (!session.transaction) return { state: 'NO_TRANSACTION', wixTxId, session, record, reason: 'buyer has not completed a payment on this session' };

  /** @type {any} */
  const tx = await elavonGet(session.transaction, creds);
  const match = verifyMatch({ wixTxId, session, tx, record });
  if (!match.ok) return { state: 'MISMATCH', wixTxId, session, tx, record, reason: match.reason };

  return { state: classifyTransaction(tx), wixTxId, session, tx, record, reason: '' };
}

// Transaction notifications usually carry no customReference, but the
// transaction links to its payment session, which does.
export async function checkTransactionHref({ creds, transactionHref }) {
  /** @type {any} */
  const tx = await elavonGet(transactionHref, creds);
  if (tx.paymentSession) return checkPaymentSession({ creds, sessionHref: tx.paymentSession });
  if (tx.customReference) {
    const wixTxId = tx.customReference;
    const record = await getSessionRecord(wixTxId);
    const match = verifyMatch({ wixTxId, session: { customReference: wixTxId }, tx, record });
    if (!match.ok) return { state: 'MISMATCH', wixTxId, tx, record, reason: match.reason };
    return { state: classifyTransaction(tx), wixTxId, tx, record, reason: '' };
  }
  return { state: 'NOT_OURS', tx, reason: 'transaction has no payment session or customReference' };
}

// ─── Final outcome to Wix, at most once per payment ──────────────────────────
async function claimFinal(wixTxId, outcome, via) {
  try {
    await wixData.insert(LOCKS_COLLECTION, {
      _id: FINAL_LOCK_PREFIX + wixTxId,
      claimedAt: new Date().toISOString(),
      outcome, via
    }, { suppressAuth: true });
    return true;
  } catch (err) {
    return false; // already claimed by another path
  }
}

async function releaseFinal(wixTxId) {
  try {
    await wixData.remove(LOCKS_COLLECTION, FINAL_LOCK_PREFIX + wixTxId, { suppressAuth: true });
  } catch (err) {
    console.error('releaseFinal failed (non-fatal):', wixTxId, err);
  }
}

// The outcome already sent to Wix for this payment ('APPROVED', 'DECLINED',
// 'CANCELED'), or null if none yet. Old payments: processed:true = APPROVED.
export async function finalOutcome(wixTxId, record) {
  try {
    const lock = await wixData.get(LOCKS_COLLECTION, FINAL_LOCK_PREFIX + wixTxId, { suppressAuth: true });
    if (lock) return lock.outcome || 'APPROVED';
  } catch (err) {
    console.error('finalOutcome lookup failed (non-fatal):', err);
  }
  return record && record.processed ? 'APPROVED' : null;
}

// outcome: 'APPROVED' | 'DECLINED' | 'CANCELED'
// Returns { submitted: true } or { submitted: false, already: <outcome> }.
// Throws if Wix rejects submitEvent (the lock is released so a later path can retry).
export async function submitFinal({ wixTxId, outcome, pluginTransactionId, reasonCode, errorCode, errorMessage, via }) {
  const won = await claimFinal(wixTxId, outcome, via);
  if (!won) {
    const already = await finalOutcome(wixTxId, null);
    console.log(`submitFinal: ${wixTxId} already final (${already}) — ${via} does nothing`);
    return { submitted: false, already };
  }
  const transaction = { wixTransactionId: wixTxId, pluginTransactionId: pluginTransactionId || 'unknown' };
  if (outcome !== 'APPROVED') {
    transaction.reasonCode   = reasonCode;
    transaction.errorCode    = errorCode || outcome;
    transaction.errorMessage = errorMessage || '';
  }
  try {
    await wixPaymentProviderBackend.submitEvent({ event: { transaction } });
  } catch (err) {
    await releaseFinal(wixTxId);
    throw err;
  }
  await patchSessionRecord(wixTxId, {
    processed: outcome === 'APPROVED',
    finalOutcome: outcome,
    finalVia: via,
    finalAt: new Date().toISOString()
  });
  return { submitted: true };
}

// Pending (5005) may be sent more than once, but never after a final outcome.
export async function submitPending({ wixTxId, pluginTransactionId, record }) {
  if (await finalOutcome(wixTxId, record)) return { submitted: false };
  await wixPaymentProviderBackend.submitEvent({
    event: { transaction: { wixTransactionId: wixTxId, pluginTransactionId, reasonCode: REASON.PENDING } }
  });
  return { submitted: true };
}

// Approve if (and only if) the check says APPROVED. Used by webhook, poll and
// the status page. Returns a short outcome string for logs.
export async function approveIfPaid(check, via) {
  if (check.state !== 'APPROVED') return check.state;
  const r = await submitFinal({ wixTxId: check.wixTxId, outcome: 'APPROVED', pluginTransactionId: check.tx?.id, via });
  return r.submitted ? 'APPROVED' : 'ALREADY_PROCESSED';
}
