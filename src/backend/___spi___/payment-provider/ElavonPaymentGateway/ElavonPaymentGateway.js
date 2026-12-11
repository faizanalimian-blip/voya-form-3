//import * as paymentProvider from 'interfaces-psp-v1-payment-service-provider';
import { getSecret } from 'wix-secrets-backend';
import wixData from 'wix-data';
import { members } from 'wix-members-backend';
import { elevate } from 'wix-auth';

// ─── Helper: Load all Elavon credentials from Secrets Manager ─────────────────
async function loadCredentials() {
  const [baseUrl, username, secret, merchantId] = await Promise.all([
    getSecret("elavon_base_url"),
    getSecret("elavon_username"),
    getSecret("elavon_secret"),
    getSecret("elavon_merchant_id")
  ]);
  return { baseUrl, username, secret, merchantId };
}

// ─── Helper: Basic Auth header for all Elavon calls ──────────────────────────
function makeHeaders(username, secret) {
  const encoded = Buffer.from(`${username}:${secret}`).toString("base64");
  return {
    "Authorization": `Basic ${encoded}`,
    "Content-Type":  "application/json",
    "Accept":        "application/json;charset=UTF-8"
  };
}

 
export const connectAccount = async (options, context) => {
  try {
    const { baseUrl, username, secret, merchantId } = await loadCredentials();

    const res = await fetch(`${baseUrl}/merchants/${merchantId}`, {
      method:  "GET",
      headers: makeHeaders(username, secret)
    });

    if (res.status === 401) return { errorCode: "INVALID_CREDENTIALS" };
    if (!res.ok)           return { errorCode: "CONNECTION_FAILED" };

    /** @type {any} */
    const merchant = await res.json();

    return {
      credentials: { username, secret, merchantId },
      accountId:   merchantId,
      accountName: merchant.name || "Elavon Account"
    };

  } catch (err) {
    console.error("connectAccount error:", err);
    return { errorCode: "CONNECTION_FAILED" };
  }
};

 
// Dec 2026 (client review 5a, 5b, 5d, 6):
//   - ElavonSessions is written with suppressAuth, so the collection can be
//     set to Admin-only (it was readable and writable by anyone).
//   - The record now also stores the amount, currency and Elavon session id,
//     so the return page / webhook / poll can check that the money Elavon took
//     is exactly what this Wix payment asked for (elavonCore.verifyMatch).
//   - Elavon order description = the real item names (was always
//     "Voyaform Pricing Plan").
//   - Shopper email: billing email, else shipping email, else the member's
//     login email (so it doesn't go blank if checkout stops asking for billing).
//   - Failures carry a Wix reasonCode (6000) so Wix shows them as failed.
//   - refundTransaction now REFUSES (reasonCode 3022) instead of returning {},
//     which Wix counted as a successful refund although no money moved.
const SITE_URL = "https://www.voyaform.com";

function itemDescription(order) {
  const names = (order?.description?.items || [])
    .map(i => String(i?.name || '').trim())
    .filter(Boolean);
  const text = names.join(', ') || 'VOYAFORM';
  return text.length > 250 ? text.slice(0, 247) + '...' : text;
}

async function shopperEmail(order) {
  const d = order?.description || {};
  const direct = d.billingAddress?.email || d.shippingAddress?.email || '';
  if (direct) return direct;
  const buyerId = d.buyerInfo?.buyerId;
  if (!buyerId) return '';
  try {
    const getMember = elevate(members.getMember);
    const m = await getMember(buyerId, { fieldsets: ['FULL'] });
    return m?.loginEmail || '';
  } catch (err) {
    return ''; // buyerId may not be a member (guest) — the email is optional for Elavon
  }
}

const fail = (errorCode, errorMessage) => ({ reasonCode: 6000, errorCode, errorMessage: errorMessage || errorCode });

export const createTransaction = async (options, context) => {
  try {
    const wixTxId = options.wixTransactionId;
    const totalAmount = options.order?.description?.totalAmount;
    const currency    = options.order?.description?.currency;

    if (!totalAmount || !currency) {
      console.error("createTransaction: missing amount or currency");
      return fail("INVALID_AMOUNT");
    }
    const rawAmount = parseInt(totalAmount, 10);
    if (isNaN(rawAmount) || rawAmount <= 0) {
      console.error("createTransaction: invalid totalAmount:", totalAmount);
      return fail("INVALID_AMOUNT");
    }
    // Wix sends minor units ("10000" = 100.00 PLN); Elavon wants "100.00"
    const amount = (rawAmount / 100).toFixed(2);

    const [{ baseUrl, username, secret }, email] = await Promise.all([loadCredentials(), shopperEmail(options.order)]);
    const headers = makeHeaders(username, secret);

    // ── CALL 1: Elavon order ────────────────────────────────────────────────
    const orderRes = await fetch(`${baseUrl}/orders`, {
      method:  "POST",
      headers,
      body: JSON.stringify({
        total:           { amount, currencyCode: currency },
        customReference: wixTxId,
        description:     itemDescription(options.order)
      })
    });
    if (!orderRes.ok) {
      console.error("POST /orders failed:", await orderRes.text());
      return fail("ORDER_CREATION_FAILED");
    }
    /** @type {any} */
    const order = await orderRes.json();
    if (!order.href) {
      console.error("POST /orders: no href in response", order);
      return fail("ORDER_CREATION_FAILED");
    }

    // ── CALL 2: Elavon payment session ──────────────────────────────────────
    const sessionBody = {
      order:               order.href,
      hppType:             "fullPageRedirect",
      returnUrl:           `${SITE_URL}/_functions/elavonReturn?wixTx=${encodeURIComponent(wixTxId)}`,
      cancelUrl:           `${SITE_URL}/_functions/elavonCancel?wixTx=${encodeURIComponent(wixTxId)}`,
      customReference:     wixTxId,
      doCreateTransaction: "true"
    };
    if (email) sessionBody.shopperEmailAddress = String(email).slice(0, 254);

    const sessionRes = await fetch(`${baseUrl}/payment-sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify(sessionBody)
    });
    if (!sessionRes.ok) {
      console.error("POST /payment-sessions failed:", await sessionRes.text());
      return fail("SESSION_CREATION_FAILED");
    }
    /** @type {any} */
    const session = await sessionRes.json();
    if (!session.url) {
      console.error("POST /payment-sessions: no url in response", session);
      return fail("SESSION_CREATION_FAILED");
    }

    // ── Remember this payment (Admin-only collection → suppressAuth) ────────
    try {
      await wixData.insert("ElavonSessions", {
        wixTxId,
        elavonSessionId: session.id,
        amount,
        currency,
        successUrl: options.order?.returnUrls?.successUrl || "",
        errorUrl:   options.order?.returnUrls?.errorUrl   || "",
        cancelUrl:  options.order?.returnUrls?.cancelUrl  || "",
        pendingUrl: options.order?.returnUrls?.pendingUrl || ""
      }, { suppressAuth: true });
    } catch (err) {
      console.error("Failed to save ElavonSessions (payment continues):", err);
    }

    console.log("createTransaction success — session.id:", session.id);
    return { pluginTransactionId: session.id, redirectUrl: session.url };

  } catch (err) {
    console.error("createTransaction error:", err);
    return fail("SESSION_CREATION_FAILED");
  }
};

// Refunds are not built yet. Refuse clearly so Wix does NOT mark the order
// refunded; refund in the Elavon portal instead. (Returning {} — the old code —
// counts as a successful refund in Wix's rules.)
export const refundTransaction = async (options, context) => {
  console.warn("refundTransaction refused — refund in the Elavon portal. wixRefundId:", options?.wixRefundId);
  return {
    pluginRefundId: `refused-${options?.wixRefundId || Date.now()}`,
    reasonCode:     3022,
    errorCode:      "REFUND_NOT_SUPPORTED",
    errorMessage:   "Refunds are not available here. Please refund this payment in the Elavon portal."
  };
};
