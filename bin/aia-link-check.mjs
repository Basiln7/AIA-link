#!/usr/bin/env node
// AIA Link checker: tests ANY project's AIA Link support against the spec (docs/SPEC.md).
// No dependencies, Node 18+.
//
// 1. Test a project as a RECEIVER (it gives you a webhook URL + code):
//      node bin/aia-link-check.mjs receiver "<webhook URL>" "<connection code>" [--events order.created] [--keep]
//    The checker plays the sender. It stops halfway and asks you to press Approve in that project's
//    admin. At the end it sends connection.cancel, so the test connection closes (--keep leaves it active).
//    It uses up the code and counts one wrong code attempt (1 of 10).
//
// 2. Test a project as a SENDER (it pastes a URL + code and sends you events):
//      node bin/aia-link-check.mjs sender [--port 5310] [--public-url https://…] [--reject] [--retry]
//    The checker plays the receiver. It prints a URL + code: paste them into the project's
//    "Send data to an app" box, then trigger one event (e.g. "Send test" or a new record).
//    --reject   reject the request instead of approving it (checks the sender stops)
//    --retry    answer the first event with 503 and check the sender retries with the same webhook-id.
//               Use a real event: "Send test" pings are never retried.
//
// Exit code 0 when every required check passed. Warnings don't fail the run.
import http from 'node:http';
import crypto from 'node:crypto';
import { sign, verify, newSecret } from '../src/aia-link.mjs';

const args = process.argv.slice(2);
const mode = args[0];
const flag = (name) => args.includes('--' + name);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i > 0 && args[i + 1] ? args[i + 1] : dflt; };

let passed = 0, failed = 0, warned = 0;
const ok = (m) => { passed++; console.log(`  \x1b[32m✓\x1b[0m ${m}`); };
const bad = (m, detail) => { failed++; console.log(`  \x1b[31m✗ ${m}\x1b[0m${detail ? `\n      ${detail}` : ''}`); };
const warn = (m) => { warned++; console.log(`  \x1b[33m! ${m}\x1b[0m`); };
const check = (cond, m, detail) => (cond ? ok(m) : bad(m, detail));
const step = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (r) => `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`;
const finish = () => {
  console.log(`\n${passed} passed, ${failed} failed${warned ? `, ${warned} warning${warned > 1 ? 's' : ''}` : ''}`);
  console.log(failed ? '\x1b[31mNOT compatible yet: fix the ✗ lines above.\x1b[0m' : '\x1b[32mCompatible with AIA Link v1.\x1b[0m');
  process.exit(failed ? 1 : 0);
};

/* ======================= RECEIVER check ======================= */
async function post(url, body, { secret, id, ts, headers = {} } = {}) {
  const raw = JSON.stringify(body);
  const h = { 'content-type': 'application/json', ...headers };
  if (secret) {
    const mid = id || 'msg_' + crypto.randomBytes(8).toString('hex');
    const t = ts || Math.floor(Date.now() / 1000);
    Object.assign(h, { 'webhook-id': mid, 'webhook-timestamp': String(t), 'webhook-signature': sign(secret, mid, t, raw) });
  }
  const res = await fetch(url, { method: 'POST', headers: h, body: raw, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json = {}; try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
  return { status: res.status, body: json, text };
}

async function checkReceiver(url, code) {
  if (!url || !code) { console.log('Usage: node bin/aia-link-check.mjs receiver "<webhook URL>" "<connection code>"'); process.exit(2); }
  const events = opt('events', 'test.ping').split(',').map((s) => s.trim()).filter(Boolean);
  const secret = newSecret();
  const request = (c) => ({ type: 'connection.request', version: 1, code: c, sender: { name: 'AIA Link checker', site: 'https://checker.example' }, events, secret });
  console.log(`Checking the RECEIVER at ${url}\nAsking to send: ${events.join(', ')}`);

  step('1. Before connecting');
  try { new URL(url); } catch (e) { bad('the webhook URL is a valid URL', e.message); return finish(); }
  if (!url.startsWith('https://')) warn('the URL is not https:// (fine for local testing only)');
  let r = await post(url, request('aial_' + 'x'.repeat(32)));
  check(r.status === 401 && r.body.code === 'invalid_code', 'a wrong code is refused with 401 invalid_code', show(r));
  check(typeof r.body.error === 'string' && r.body.error.length > 0, 'errors carry a readable "error" message', show(r));
  r = await post(url, { type: 'connection.status', version: 1 });
  check(r.status === 401, 'an unsigned connection.status is refused with 401', show(r));

  step('2. Connection request');
  r = await post(url, request(code));
  if (r.status === 400 && r.body.code === 'unsupported_events') {
    bad('the receiver accepts the requested events', `${show(r)}\n      Run again with --events ${(r.body.supported || []).join(',') || '<its event types>'} (and a NEW code: this one is still unused)`);
    return finish();
  }
  check(r.status === 202 && r.body.status === 'pending', 'the right code → 202 { status: "pending" }', show(r));
  if (r.status !== 202 && r.status !== 200) return finish();
  check(r.body.receiver && r.body.receiver.name, 'the answer names the receiver (receiver.name)', show(r));
  const again = await post(url, request(code));
  check(again.status === 401 && again.body.code === 'code_used', 'the same code again → 401 code_used', show(again));

  step('3. While pending');
  r = await post(url, { type: 'connection.status', version: 1 }, { secret });
  check(r.status === 200 && r.body.status === 'pending', 'signed connection.status → pending', show(r));
  r = await post(url, { type: 'connection.status', version: 1 }, { secret: newSecret() });
  check(r.status === 401, 'a wrong signature → 401', show(r));
  r = await post(url, { type: 'connection.status', version: 1 }, { secret, ts: Math.floor(Date.now() / 1000) - 600 });
  check(r.status === 401, 'a 10-minute-old timestamp → 401 (replay protection)', show(r));
  r = await post(url, { id: 'evt_early', type: events[0], version: 1, timestamp: new Date().toISOString(), data: {} }, { secret, id: 'evt_early_' + Date.now() });
  check(r.status === 409, 'an event before approval → 409 not_approved', show(r));

  step('4. Approval');
  console.log(`  → Open the receiver's admin now and press \x1b[1mApprove\x1b[0m on "AIA Link checker". Waiting up to 5 minutes…`);
  let status = 'pending';
  const end = Date.now() + 5 * 60e3;
  while (status === 'pending' && Date.now() < end) {
    await sleep(3000);
    r = await post(url, { type: 'connection.status', version: 1 }, { secret });
    status = r.body.status || 'error';
  }
  if (status !== 'active') { bad('the admin approved (status became "active")', `last answer: ${show(r)}`); return finish(); }
  ok('approved: connection.status → active');

  step('5. Events');
  const eid = 'evt_check_' + crypto.randomBytes(6).toString('hex');
  const ping = { id: eid, type: 'test.ping', version: 1, timestamp: new Date().toISOString(), data: { message: 'AIA Link checker' } };
  r = await post(url, ping, { secret, id: eid });
  check(r.status >= 200 && r.status < 300, 'a signed test.ping → 2xx', show(r));
  const r2 = await post(url, ping, { secret, id: eid });
  check(r2.status >= 200 && r2.status < 300, 'the same webhook-id again (a retry) → 2xx, not an error', show(r2));
  r = await post(url, ping, { secret: newSecret(), id: 'evt_forged' });
  check(r.status === 401, 'a forged signature → 401', show(r));
  r = await post(url, { ...ping, type: 'something.unapproved' }, { secret, id: 'evt_unapproved_' + Date.now() });
  check(r.status >= 200 && r.status < 300, 'an event type that wasn\'t approved → 2xx (ignored), not a retry loop', show(r));
  r = await post(url, ping, { secret, id: 'evt_browser', headers: { origin: 'https://evil.example' } });
  if (r.status === 403) ok('a call from a web browser (Origin header) is refused');
  else warn('calls with a browser Origin header are not refused (recommended: 403)');

  step('6. Closing');
  if (flag('keep')) { console.log('  --keep: the test connection stays active. Disconnect it in the receiver\'s admin when done.'); return finish(); }
  r = await post(url, { type: 'connection.cancel', version: 1 }, { secret });
  check(r.status === 200, 'connection.cancel → 200', show(r));
  r = await post(url, { ...ping, id: 'evt_after' }, { secret, id: 'evt_after_' + Date.now() });
  check(r.status === 410, 'an event after cancel → 410 Gone', show(r));
  r = await post(url, { type: 'connection.status', version: 1 }, { secret });
  check(['cancelled', 'revoked'].includes(r.body.status), 'connection.status after cancel → cancelled', show(r));
  finish();
}

/* ======================= SENDER check ======================= */
async function checkSender() {
  const port = Number(opt('port', 5310));
  const base = (opt('public-url', `http://127.0.0.1:${port}`)).replace(/\/+$/, '');
  const reject = flag('reject'), retry = flag('retry');
  const code = 'aial_' + crypto.randomBytes(24).toString('base64url');
  const id = 'lnk_' + crypto.randomBytes(8).toString('hex');
  const url = `${base}/aia-link?id=${id}`;
  const link = { status: 'invited', code_hash: crypto.createHash('sha256').update(code).digest('hex') };
  const seen = new Map();          // webhook-id → times received
  let statusChecks = 0, pendingChecks = 0;
  let resolveEvent; const gotEvent = new Promise((r) => { resolveEvent = r; });
  let resolveRetry; const gotRetry = new Promise((r) => { resolveRetry = r; });
  let resolveDecisionSeen; const decisionSeen = new Promise((r) => { resolveDecisionSeen = r; });
  let resolveCancel; const gotCancel = new Promise((r) => { resolveCancel = r; });
  let firstEventId = null;

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = ''; for await (const c of req) raw += c;
    const u = new URL(req.url, 'http://x');
    if (req.method !== 'POST' || u.pathname !== '/aia-link') return send(404, { error: 'not found', code: 'not_found' });
    if (u.searchParams.get('id') !== id) return send(404, { error: 'Nothing is waiting at this URL.', code: 'not_found' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) bad('requests use Content-Type: application/json', req.headers['content-type']);
    let body; try { body = JSON.parse(raw); } catch (e) { bad('the body is JSON', raw.slice(0, 100)); return send(400, { error: 'bad json', code: 'invalid_json' }); }

    if (body.type === 'connection.request') {
      step('2. Connection request received');
      check(body.version === 1, '"version": 1', JSON.stringify(body.version));
      const codeOk = typeof body.code === 'string' && crypto.createHash('sha256').update(body.code).digest('hex') === link.code_hash;
      check(codeOk, 'it sent the code you pasted');
      check(body.sender && typeof body.sender.name === 'string' && body.sender.name.trim(), `"sender.name" is set (${body.sender && body.sender.name})`);
      if (body.sender && body.sender.site) { try { new URL(body.sender.site); ok(`"sender.site" is a web address (${body.sender.site})`); } catch (e) { bad('"sender.site" is a web address', body.sender.site); } }
      else warn('"sender.site" is empty: the receiver\'s admin can\'t see which website is asking');
      check(Array.isArray(body.events) && body.events.length > 0, `"events" lists what it will send (${(body.events || []).join(', ')})`);
      const secOk = typeof body.secret === 'string' && /^whsec_[A-Za-z0-9+/=]{24,}$/.test(body.secret) && Buffer.from(body.secret.slice(6), 'base64').length >= 16;
      check(secOk, '"secret" is a whsec_… secret with 16+ random bytes');
      check(!req.headers['webhook-signature'], 'the request itself is not signed (the code is the proof)');
      if (!codeOk || link.status !== 'invited') return send(401, { error: 'Wrong connection code.', code: 'invalid_code' });
      Object.assign(link, { status: 'pending', secret: body.secret, events: body.events, sender: body.sender });
      console.log('  Answering 202 pending. Waiting for the sender to ask for the decision (connection.status)…');
      return send(202, { status: 'pending', receiver: { name: 'AIA Link checker' }, message: 'Waiting for approval.' });
    }

    if (!link.secret) return send(401, { error: 'Not connected.', code: 'bad_signature' });
    const valid = verify(link.secret, req.headers, raw);
    if (!valid) { bad('messages are signed with the secret from the request (Standard Webhooks)', `webhook-id=${req.headers['webhook-id']} ts=${req.headers['webhook-timestamp']}`); return send(401, { error: 'bad signature', code: 'bad_signature' }); }

    if (body.type === 'connection.status') {
      statusChecks++;
      if (link.status === 'pending') {
        pendingChecks++;
        if (pendingChecks === 1) {
          step('3. Decision');
          ok('it asks for the decision with a signed connection.status');
          link.status = reject ? 'rejected' : 'active';
          console.log(`  The checker ${reject ? 'REJECTS' : 'APPROVES'} now. Answering "pending" this once; the next check gets "${link.status}".`);
          return send(200, { status: 'pending', receiver: { name: 'AIA Link checker' } });
        }
      }
      if (link.status !== 'pending') resolveDecisionSeen();
      return send(200, { status: link.status, receiver: { name: 'AIA Link checker' } });
    }
    if (body.type === 'connection.cancel') {
      ok('it sends connection.cancel when the connection is removed');
      link.status = 'cancelled';
      resolveCancel();
      return send(200, { status: 'cancelled' });
    }

    // An ordinary event
    const wid = req.headers['webhook-id'];
    seen.set(wid, (seen.get(wid) || 0) + 1);
    if (link.status !== 'active') {
      bad(`it sends no events unless approved (got "${body.type}" while ${link.status})`);
      return send(link.status === 'pending' ? 409 : 410, { error: 'not active', code: link.status === 'pending' ? 'not_approved' : 'gone' });
    }
    if (!firstEventId) {
      firstEventId = wid;
      step('5. Event received');
      ok(`signed event "${body.type}" (webhook-id ${wid})`);
      check(body.id && body.type && body.version && body.timestamp && 'data' in body, 'the body has id, type, version, timestamp and data');
      check(body.id === wid, 'the body\'s id equals the webhook-id header', `${body.id} vs ${wid}`);
      check(Math.abs(Date.now() / 1000 - Number(req.headers['webhook-timestamp'])) < 60, 'the timestamp is current');
      check(body.type === 'test.ping' || (link.events || []).includes(body.type), `"${body.type}" is one of the approved events`);
      if (retry) { console.log('  --retry: answering 503 to see whether it comes again with the same webhook-id…'); return send(503, { error: 'try later', code: 'temporary_failure' }); }
      resolveEvent();
      return send(200, { ok: true });
    }
    if (retry && wid === firstEventId) { ok(`retried with the same webhook-id after a 503 (attempt ${seen.get(wid)})`); resolveRetry(); return send(200, { ok: true }); }
    return send(200, { ok: true });
  });
  await new Promise((r) => server.listen(port, r));

  console.log('Checking a SENDER. In the project\'s admin, open "Send data to an app" and paste:\n');
  console.log(`  Webhook URL      ${url}`);
  console.log(`  Connection code  ${code}\n`);
  if (!opt('public-url')) console.log('  (127.0.0.1 only works if that project runs on this computer and allows local URLs.\n   For a project on a server, expose this port with a tunnel and pass --public-url.)\n');
  step('1. Waiting for the connection request (10 minutes)…');
  const timeout = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for ' + what)), ms));
  try {
    await Promise.race([decisionSeen, timeout(10 * 60e3, 'the request and two status checks (does it check every minute, and is there a "Check now" button?)')]);
    step('4. After the decision');
    if (reject) {
      ok('it learned the request was rejected');
      console.log('  Check its admin: the connection should say Rejected and sending should be off. Waiting 20 s for stray events…');
      await sleep(20000);
      check(![...seen.keys()].length, 'nothing was sent after the rejection');
      server.close(); return finish();
    }
    ok('it learned the request was approved');
    console.log('  → Now make it send something: press "Send test" or create a record. Waiting up to 5 minutes…');
    await Promise.race([gotEvent, retry ? gotRetry : new Promise(() => {}), timeout(5 * 60e3, 'an event')]);
    if (retry) await Promise.race([gotRetry, timeout(4 * 60e3, 'a retry of the same event (5xx must be retried)')]);
    console.log('\n  Optional: remove the connection in its admin now to check connection.cancel (waiting 30 s)…');
    await Promise.race([gotCancel, sleep(30000)]);
    if (link.status !== 'cancelled') warn('no connection.cancel received (it is a courtesy, not required)');
  } catch (e) { bad(e.message); }
  setTimeout(() => { server.close(); finish(); }, 100);   // let the last answer go out
}

if (mode === 'receiver') await checkReceiver(args[1], args[2]);
else if (mode === 'sender') await checkSender();
else {
  console.log('Usage:\n  node bin/aia-link-check.mjs receiver "<webhook URL>" "<connection code>" [--events a,b] [--keep]\n  node bin/aia-link-check.mjs sender [--port 5310] [--public-url https://…] [--reject] [--retry]');
  process.exit(2);
}
