// My VOYA · page code. Loads the data of the logged-in member and passes it to the <my-voya> element.
import { getMyVoya, cancelMyBooking, updateMyProfile } from 'backend/myVoya.web';
import { authentication } from 'wix-members-frontend';
import wixLocationFrontend from 'wix-location-frontend';

let busy = false;

function show(el, data) { el.setAttribute('data', JSON.stringify(data)); }

async function load(el) {
  try {
    const res = await getMyVoya();
    if (res && res.ok) { show(el, res.data); return; }
    if (res && res.reason === 'not-logged-in') { await authentication.promptLogin({ mode: 'login' }); return load(el); }
    show(el, { state: 'error' });
  } catch (e) {
    console.error('My VOYA load', e);
    show(el, { state: 'error' });
  }
}

// Cancels the class from the My VOYA button, reloads the data and shows a short message in the element.
// One cancellation at a time: a second one waits until the first has finished and the page has reloaded.
let cancelQueue = Promise.resolve();
function cancel(el, id) { cancelQueue = cancelQueue.then(() => doCancel(el, id)).catch(() => {}); }

async function doCancel(el, id) {
  let msg = 'We could not cancel this class. Try again, or write to hello@voyaform.com.';
  try {
    const res = await cancelMyBooking(id);
    if (res && res.ok) { msg = 'Class cancelled. A class booked with your pass is back on your pass.'; }
    else if (res && res.reason === 'too-late') { msg = 'Less than 12 h to go: this class can no longer be cancelled.'; }
    if (res && !res.ok) { console.error('My VOYA cancel refused', res.reason, res.detail || ''); }
  } catch (e) {
    console.error('My VOYA cancel', e);
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await load(el);
  say(el, msg);
}

function say(el, msg) { el.setAttribute('notice', msg + '|' + Date.now()); }

// Saves name and phone from the profile card, then reloads the data.
async function saveProfile(el, d) {
  let msg = 'We could not save your changes. Try again, or write to hello@voyaform.com.';
  try {
    const res = await updateMyProfile({ first: d.first, last: d.last, phone: d.phone });
    if (res && res.ok) { msg = 'Saved.'; }
    else if (res && res.reason === 'phone') { msg = 'Please check the phone number.'; }
    else if (res && res.reason === 'name') { msg = 'Please add your first name.'; }
  } catch (e) {
    console.error('My VOYA profile', e);
  }
  await load(el);
  say(el, msg);
}

// Password: Wix sends its own email with a link to set a new password.
async function sendPasswordLink(el, email) {
  if (busy || !email) { return; }
  busy = true;
  let msg = 'We could not send the link. Log out and use "Forgot password?" in the login window.';
  try {
    await authentication.sendSetPasswordEmail(email);
    msg = 'We sent a link to set a new password to ' + email + '.';
  } catch (e) {
    console.error('My VOYA password', e);
  }
  say(el, msg);
  setTimeout(() => { busy = false; }, 20000);
}

$w.onReady(function () {
  const el = $w('#customElement1');
  show(el, { state: 'loading' });
  el.on('voya-action', (event) => {
    const a = event && event.detail ? event.detail.action : '';
    if (a === 'logout') { authentication.logout(); wixLocationFrontend.to('/'); }
    else if (a === 'save-profile') { saveProfile(el, event.detail); }
    else if (a === 'change-password') { sendPasswordLink(el, event.detail.email); }
    else if (a === 'cancel-yes') { cancel(el, event.detail.id); }
  });
  authentication.onLogin(() => load(el));
  if (authentication.loggedIn()) { load(el); } else { authentication.promptLogin({ mode: 'login' }).catch(() => wixLocationFrontend.to('/')); }
});
