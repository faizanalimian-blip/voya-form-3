// Runs on every page of the site (header and footer live here).
// 1) VOYANEWS sign-up box in the footer: shown only on the homepage (Barto, 2 Dec 2026).
//    It sits in the first column of the footer strip #columnStrip18 (the second column holds Contact & legal links).
// 2) Quiet pages (Barto, 2 Dec 2026): on the client account pages (/account/...) and on the booking form (/booking-form)
//    the whole footer content is folded away (partner logos, globe logo, company details, contact strip), so nothing distracts.
//    Every other page keeps the full footer. To add a page, put the first part of its address into QUIET_PAGES.
// Both run in onReady, so the server-rendered page already comes in its final shape, and again on every in-site navigation.
import wixLocationFrontend from 'wix-location-frontend';
import { session } from 'wix-storage-frontend';
import { authentication } from 'wix-members-frontend';
import { getMyPassWindow } from 'backend/myVoya.web';

const QUIET_PAGES = ['account', 'booking-form'];
let foldedByUs = [];

function firstPart() {
    const parts = String(wixLocationFrontend.url || '').split('?')[0].split('#')[0].split('/');
    return parts[3] || '';
}

function isHome() {
    return firstPart() === '';
}

function syncNewsletter() {
    try {
        const col = $w('#columnStrip18').columns[0];
        if (!col) { return; }
        if (isHome()) { col.expand(); } else { col.collapse(); }
    } catch (err) {
        console.error('VOYANEWS footer toggle', err);
    }
}

function syncQuietFooter() {
    try {
        const quiet = QUIET_PAGES.indexOf(firstPart()) !== -1;
        if (quiet) {
            const footer = $w('#columnStrip18').parent;
            (footer.children || []).forEach((el) => {
                try {
                    if (!el.collapsed) { el.collapse(); foldedByUs.push(el); }
                } catch (e) { /* element cannot be folded: leave it */ }
            });
        } else {
            foldedByUs.forEach((el) => { try { el.expand(); } catch (e) { /* ignore */ } });
            foldedByUs = [];
        }
    } catch (err) {
        console.error('Quiet footer toggle', err);
    }
}

function syncFooter() {
    syncQuietFooter();
    syncNewsletter();
}

// 3) Booking form note (Barto, 2 Dec 2026): for a logged-in member the end dates of their active passes are put into
//    session storage (key vfPassWindow). The Custom Code snippet "VOYAFORM booking form pass note" reads them and tells the
//    client when the pass ends before the chosen class, instead of only showing the options to pay.
async function syncPassNote() {
    try {
        if (firstPart() !== 'booking-form') { return; }
        if (!authentication.loggedIn()) { session.removeItem('vfPassWindow'); return; }
        const res = await getMyPassWindow();
        if (res && res.ok) { session.setItem('vfPassWindow', JSON.stringify(res)); } else { session.removeItem('vfPassWindow'); }
    } catch (err) {
        console.error('Booking form pass note', err);
    }
}

$w.onReady(function () {
    syncFooter();
    syncPassNote();
    wixLocationFrontend.onChange(() => { syncFooter(); syncPassNote(); });
    authentication.onLogin(() => syncPassNote());
});
