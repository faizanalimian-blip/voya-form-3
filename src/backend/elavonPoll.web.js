// Dec 2026: the poll logic moved to backend/elavonPollJob.js (a plain backend
// file the scheduled job calls directly). This web method is kept only so the
// poll can still be run by hand while logged in as the site owner; it was
// Permissions.Anyone before, which let anyone trigger it from a browser.
import { Permissions, webMethod } from 'wix-web-module';
import { runElavonPoll } from 'backend/elavonPollJob';

export const pollElavonNotifications = webMethod(Permissions.Admin, async () => {
  return runElavonPoll();
});
