// ─────────────────────────────────────────────────────────────────────────────
// FILE: backend/elavonPollJob.js   (Dec 2026)
// Hourly BACKUP for the Elavon webhook: reads Elavon's notification list and
// approves any payment Wix has not heard about yet (e.g. BLIK confirmed in the
// bank app after the buyer left). Scheduled in jobs.config.
//
// Dec 2026 fixes (client review points 3b, 5c, 5b):
//   - Plain backend .js file, so it can NOT be triggered from the browser
//     (the old pollElavonNotifications was a public web method).
//   - "Last polled" only moves forward after a fully successful run, and each
//     run re-reads a 15-minute overlap. Before, a failed run still moved it
//     forward and those notifications were never looked at again.
//   - Uses elavonCore.js: Elavon host check, reference + amount check, and the
//     at-most-once lock. Approvals only (declines come from the return page).
// ─────────────────────────────────────────────────────────────────────────────

import wixData from 'wix-data';
import {
  loadCredentials, makeHeaders, isElavonUrl, checkPaymentSession,
  checkTransactionHref, approveIfPaid, finalOutcome
} from 'backend/elavonCore';

const FIRST_RUN_LOOKBACK_HOURS = 24;
const OVERLAP_MINUTES = 15;
const MAX_PAGES = 10;
const RELEVANT_EVENTS = ['saleAuthorized', 'saleCaptured', 'saleSettled', 'saleAuthorizationPending'];

async function getPollState() {
  try {
    const result = await wixData.query('ElavonPollState').find({ suppressAuth: true });
    if (result.items.length > 0) {
      return { record: result.items[0], lastPolledAt: new Date(result.items[0].lastPolledAt) };
    }
  } catch (err) {
    console.error('ElavonPollState lookup failed, using default lookback:', err);
  }
  return { record: null, lastPolledAt: new Date(Date.now() - FIRST_RUN_LOOKBACK_HOURS * 3600 * 1000) };
}

async function savePollState(record, timestamp) {
  if (record) {
    await wixData.update('ElavonPollState', { ...record, lastPolledAt: timestamp }, { suppressAuth: true });
  } else {
    await wixData.insert('ElavonPollState', { lastPolledAt: timestamp }, { suppressAuth: true });
  }
}

// Pure: should "last polled" move forward after this run?
export function shouldAdvance({ topLevelErrors, hitPageCap }) {
  return topLevelErrors.length === 0 && !hitPageCap;
}

async function processNotification(n, creds) {
  if (!RELEVANT_EVENTS.includes(n.eventType)) return null;
  if (n.resourceType !== 'paymentSession' && n.resourceType !== 'transaction') return null;
  if (!isElavonUrl(n.resource, creds.baseUrl)) {
    return { notificationId: n.id, outcome: 'REFUSED', errorMessage: 'resource is not an Elavon URL' };
  }
  const check = n.resourceType === 'paymentSession'
    ? await checkPaymentSession({ creds, sessionHref: n.resource })
    : await checkTransactionHref({ creds, transactionHref: n.resource });

  const out = {
    notificationId: n.id, eventType: n.eventType, matchedVia: n.resourceType,
    wixTxId: check.wixTxId || null, txState: check.tx?.state ?? null,
    outcome: check.state, errorMessage: check.reason || null
  };
  if (check.state === 'APPROVED') {
    out.outcome = await approveIfPaid(check, 'poll');
    if (out.outcome === 'ALREADY_PROCESSED') {
      const prior = await finalOutcome(check.wixTxId, null);
      if (prior && prior !== 'APPROVED') out.outcome = 'PAID_BUT_WIX_SAYS_' + prior;
    }
  }
  return out;
}

export async function runElavonPoll() {
  const runStartedAt = new Date();
  const results = [];
  const topLevelErrors = [];
  let notificationsFound = 0;
  let checked = 0;
  let hitPageCap = false;
  let since = null;

  try {
    const creds = await loadCredentials();
    const headers = makeHeaders(creds.username, creds.secret);
    const state = await getPollState();
    since = new Date(state.lastPolledAt.getTime() - OVERLAP_MINUTES * 60 * 1000);
    const sinceIso = since.toISOString();

    let pageToken = null;
    let pageCount = 0;
    do {
      let url = `${creds.baseUrl}/notifications?filter=createdAt_ge_${encodeURIComponent(sinceIso)}&limit=200`;
      if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
      const res = await fetch(url, { method: 'GET', headers });
      if (!res.ok) {
        topLevelErrors.push({ step: 'GET /notifications', status: res.status, detail: (await res.text()).slice(0, 300) });
        break;
      }
      /** @type {any} */
      const data = await res.json();
      const items = data.items || [];
      notificationsFound += items.length;

      for (const n of items) {
        try {
          const r = await processNotification(n, creds);
          if (r) { checked++; results.push(r); }
        } catch (err) {
          results.push({ notificationId: n.id, outcome: 'PROCESSING_ERROR', errorMessage: String(err?.message || err).slice(0, 300) });
        }
      }
      pageToken = data.nextPageToken || null;
      pageCount++;
    } while (pageToken && pageCount < MAX_PAGES);
    hitPageCap = !!pageToken;

    if (shouldAdvance({ topLevelErrors, hitPageCap })) {
      await savePollState(state.record, runStartedAt.toISOString());
    } else {
      console.warn('elavonPoll: run incomplete — "last polled" NOT moved forward, next run re-reads this window');
    }
  } catch (err) {
    console.error('elavonPoll: run failed:', err);
    topLevelErrors.push({ step: 'unhandled', detail: String(err?.message || err).slice(0, 300) });
  }

  const processedCount = results.filter(r => r.outcome === 'APPROVED').length;
  const hadErrors = topLevelErrors.length > 0 || hitPageCap ||
    results.some(r => ['PROCESSING_ERROR', 'REFUSED', 'MISMATCH'].includes(r.outcome) || String(r.outcome).startsWith('PAID_BUT'));

  try {
    await wixData.insert('ElavonPollLog', {
      source:              'poll',
      runAt:               runStartedAt.toISOString(),
      sinceTimestamp:      since ? since.toISOString() : '',
      notificationsFound,
      transactionsChecked: checked,
      processedCount,
      resultsJson:         JSON.stringify(results).slice(0, 60000),
      errorsJson:          JSON.stringify(hitPageCap ? [...topLevelErrors, { step: 'page cap', detail: `more than ${MAX_PAGES} pages` }] : topLevelErrors),
      hadErrors
    }, { suppressAuth: true });
  } catch (err) {
    console.error('elavonPoll: failed to write ElavonPollLog:', err);
  }

  console.log(`elavonPoll: done — ${processedCount} approved, ${checked} checked, hadErrors=${hadErrors}`);
  return { processedCount, notificationsFound, checked, hadErrors };
}
