// AIA Link v1: connect two apps with a URL, a one-time code and an approval. Protocol: docs/SPEC.md
// No dependencies, Node 18+. Install the package, or copy this one file into your project.
//
// RECEIVER: you hand out a webhook URL + a one-time code, and you approve who may send.
//   createInvite → handleIncoming (your POST route) → approve / reject / disconnect
// SENDER: you paste someone's URL + code, then wait for their approval.
//   requestConnection → checkStatus (every minute) → queueEvent + flushOutbox (or sendEvent)
//
// `store` is yours: async functions over a table keyed by link id: { get(id) → link | null, put(link) }
// Encrypt link.secret at rest. With several server processes, make "use the code" one atomic update
// (set pending only WHERE status = 'invited'), so a code can never be used twice.
import crypto from 'node:crypto';

export const VERSION = 1;
/** Minutes to wait before each retry; after the last one the job is marked failed. */
export const RETRY_MINUTES = [1, 5, 30, 120, 360, 720, 1440];
const CODE_TTL_MS = 24 * 3600e3;
const PENDING_TTL_MS = 7 * 86400e3;
const MAX_BAD_CODES = 10;
const TOLERANCE_S = 300;
const TIMEOUT_MS = 8000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const sameText = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const now = () => new Date().toISOString();
const reply = (status, body) => ({ status, body });
const fail = (status, code, error, extra = {}) => reply(status, { error, code, ...extra });

/* ---------------- Signing (Standard Webhooks) ---------------- */
export const newSecret = () => 'whsec_' + crypto.randomBytes(24).toString('base64');
export function sign(secret, id, timestamp, body) {
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  return 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}
export function verify(secret, headers, rawBody) {
  const h = (k) => headers[k] || headers[k.toLowerCase()];
  const id = h('webhook-id'), ts = Number(h('webhook-timestamp'));
  if (!id || !ts || Math.abs(Date.now() / 1000 - ts) > TOLERANCE_S) return false;
  const expected = Buffer.from(sign(secret, id, ts, rawBody).slice(3), 'base64');
  return String(h('webhook-signature') || '').split(' ').some((p) => {
    if (!p.startsWith('v1,')) return false;
    const given = Buffer.from(p.slice(3), 'base64');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

/* ================= Receiver ================= */

/** A new link and its one-time code. Show the code once; only its hash is stored. */
export async function createInvite(store, { name, baseUrl }) {
  const id = 'lnk_' + crypto.randomBytes(8).toString('hex');
  const code = 'aial_' + crypto.randomBytes(24).toString('base64url');
  const link = { id, name: clean(name, 60) || 'App', status: 'invited', code_hash: sha256(code), code_expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(), bad_codes: 0, created_at: now() };
  await store.put(link);
  const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}id=${id}`;
  return { link, url, code };
}

const statusOf = (link) => (link.status === 'pending' && Date.now() - Date.parse(link.requested_at) > PENDING_TTL_MS ? 'expired' : link.status);

async function decide(store, id, from, to) {
  const link = await store.get(id);
  if (!link || !from.includes(statusOf(link))) return null;
  link.status = to;
  link.decided_at = now();
  await store.put(link);
  return link;
}
export const approve = (store, id) => decide(store, id, ['pending'], 'active');
export const reject = (store, id) => decide(store, id, ['pending'], 'rejected');
export const disconnect = (store, id) => decide(store, id, ['pending', 'active'], 'revoked');
/** A fresh code for a link nobody used yet. */
export async function newCode(store, id) {
  const link = await store.get(id);
  if (!link || link.status !== 'invited') return null;
  const code = 'aial_' + crypto.randomBytes(24).toString('base64url');
  Object.assign(link, { code_hash: sha256(code), code_expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(), bad_codes: 0 });
  await store.put(link);
  return code;
}

/**
 * Handles one POST to your webhook URL. Returns { status, body } to send back as JSON.
 *   accept        event types you can take (test.ping is always fine)
 *   onEvent       async (link, event) → anything JSON; throw to answer 500 (the sender retries)
 *   isDuplicate   optional async (link, eventId) → true if already processed (retries reuse the id). Only look; don't record here
 *   markProcessed optional async (link, eventId), called after onEvent succeeded: record the id here, so
 *                 an event whose processing failed is processed again when it is retried
 */
export async function handleIncoming(store, { id, headers, rawBody, accept = [], receiverName = 'App', onEvent, isDuplicate, markProcessed }) {
  if (headers.origin) return fail(403, 'browser_not_allowed', 'This URL is for servers, not web browsers.');
  const link = id && /^lnk_[a-f0-9]{16}$/.test(id) ? await store.get(id) : null;
  if (!link) return fail(404, 'not_found', 'Nothing is waiting at this URL.');
  let body;
  try { body = JSON.parse(rawBody); if (!body || typeof body !== 'object') throw new Error(); } catch (e) { return fail(400, 'invalid_json', 'The body is not valid JSON.'); }
  const type = typeof body.type === 'string' ? body.type : '';

  if (type === 'connection.request') {
    if ((link.bad_codes || 0) >= MAX_BAD_CODES) return fail(429, 'rate_limited', 'Too many wrong codes for this URL. Ask its admin for a new code.');
    if (typeof body.code !== 'string' || !sameText(sha256(body.code), link.code_hash)) {
      link.bad_codes = (link.bad_codes || 0) + 1;
      await store.put(link);
      return fail(401, 'invalid_code', 'Wrong connection code.');
    }
    if (link.status !== 'invited') return fail(401, 'code_used', 'This code was already used. Ask for a new one.');
    if (Date.parse(link.code_expires_at) < Date.now()) return fail(401, 'code_expired', 'This code is more than 24 hours old. Ask for a new one.');
    const events = Array.isArray(body.events) ? [...new Set(body.events)].filter((e) => typeof e === 'string').slice(0, 20) : [];
    const unsupported = events.filter((e) => e !== 'test.ping' && !accept.includes(e));
    if (!events.length) return fail(400, 'invalid_request', '"events" must list what you will send.');
    if (unsupported.length) return fail(400, 'unsupported_events', `Can't receive: ${unsupported.join(', ')}.`, { supported: accept });
    const secret = typeof body.secret === 'string' && /^whsec_[A-Za-z0-9+/=]{24,}$/.test(body.secret) ? body.secret : '';
    if (!secret) return fail(400, 'invalid_request', '"secret" must be a whsec_… secret.');
    let site = '';
    try { site = body.sender && body.sender.site ? new URL(body.sender.site).origin : ''; } catch (e) { /* leave empty */ }
    Object.assign(link, {
      status: 'pending', sender: { name: clean(body.sender && body.sender.name, 80) || 'Unnamed app', site },
      events, secret, requested_at: now()
    });
    await store.put(link);
    return reply(202, { status: 'pending', receiver: { name: receiverName }, message: `Waiting for the admin of ${receiverName} to approve.` });
  }

  if (!link.secret || !verify(link.secret, headers, rawBody)) return fail(401, 'bad_signature', 'Missing, wrong or old signature.');
  const status = statusOf(link);
  if (type === 'connection.status') return reply(200, { status, receiver: { name: receiverName } });
  if (type === 'connection.cancel') {
    if (['pending', 'active'].includes(status)) { link.status = 'cancelled'; link.decided_at = now(); await store.put(link); }
    return reply(200, { status: 'cancelled' });
  }
  if (status === 'pending') return fail(409, 'not_approved', 'Not approved yet.');
  if (status !== 'active') return fail(410, 'gone', 'This connection is closed. Stop sending.');
  if (!link.events.includes(type)) return reply(200, { ok: true, ignored: true });
  if (type === 'test.ping') return reply(200, { ok: true, result: 'pong' });
  const eventId = headers['webhook-id'];
  if (isDuplicate && await isDuplicate(link, eventId)) return reply(200, { ok: true, duplicate: true });
  try {
    const result = onEvent ? await onEvent(link, body) : null;
    if (markProcessed) await markProcessed(link, eventId);
    return reply(200, { ok: true, result: result ?? null });
  } catch (e) {
    console.error('[aia-link] event failed:', e);
    return fail(500, 'temporary_failure', 'Try again later.');
  }
}

/* ================= Sender ================= */

function checkUrl(url) {
  const u = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new Error('The webhook URL must start with https://');
  return u;
}

async function post(url, body, secret, id) {
  const raw = JSON.stringify(body);
  const headers = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'AIA-Link/1' };
  if (secret) {
    const msgId = id || 'msg_' + crypto.randomBytes(12).toString('hex');
    const ts = Math.floor(Date.now() / 1000);
    Object.assign(headers, { 'webhook-id': msgId, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secret, msgId, ts, raw) });
  }
  const res = await fetch(checkUrl(url), { method: 'POST', headers, body: raw, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  let json = {};
  try { json = JSON.parse((await res.text()).slice(0, 8000)) || {}; } catch (e) { /* not JSON */ }
  return { status: res.status, body: json };
}

/** Sends connection.request. Returns the link to save, or throws an Error whose message is for your admin. */
export async function requestConnection({ url, code, sender, events }) {
  const secret = newSecret();
  const r = await post(url, { type: 'connection.request', version: VERSION, code: String(code).trim(), sender, events, secret });
  if (r.status !== 200 && r.status !== 202) throw new Error(r.body.error || `The other app answered HTTP ${r.status}.`);
  return { id: 'out_' + crypto.randomBytes(8).toString('hex'), url, secret, events, status: r.body.status === 'active' ? 'active' : 'pending', receiver_name: clean(r.body.receiver && r.body.receiver.name, 80), requested_at: now() };
}

/** Asks for the decision; updates and returns link.status ('pending', 'active', 'rejected', 'revoked', 'expired', 'failed'). */
export async function checkStatus(link) {
  if (link.status !== 'pending') return link.status;
  if (Date.now() - Date.parse(link.requested_at) > PENDING_TTL_MS) return (link.status = 'expired');
  try {
    const r = await post(link.url, { type: 'connection.status', version: VERSION }, link.secret);
    const s = r.body.status;
    if (r.status === 200 && ['active', 'pending', 'rejected', 'expired'].includes(s)) link.status = s;
    else if (r.status === 410 || (r.status === 200 && ['revoked', 'cancelled'].includes(s))) link.status = 'revoked';
    else if (r.status === 404) link.status = 'failed';
    link.checked_at = now();
  } catch (e) { link.last_error = e.message; }   // network trouble: still pending, ask again later
  return link.status;
}

/**
 * Sends one event. Returns { status, body }. Retry 5xx and network errors with backoff, using the SAME
 * eventId, so the receiver can drop duplicates. A 410 means the connection was closed: set link.status
 * to 'revoked' and stop.
 */
export async function sendEvent(link, type, data, eventId = newEventId(), timestamp = now()) {
  if (link.status !== 'active') throw new Error('Not approved yet: call checkStatus() until it is active.');
  const r = await post(link.url, { id: eventId, type, version: VERSION, timestamp, data }, link.secret, eventId);
  if (r.status === 410) link.status = 'revoked';
  return r;
}

const newEventId = () => 'evt_' + crypto.randomBytes(12).toString('hex');

/* ---------------- Outbox: events survive restarts, outages and waiting for approval ---------------- */
// `outbox` is yours too: { put(job), due(isoTime) → jobs with status 'pending' and next_at <= isoTime, oldest first }

/** Saves an event to send. Kept while the link is pending. Returns the job, or null if this link doesn't take it. */
export async function queueEvent(outbox, link, type, data) {
  if (!['pending', 'active'].includes(link.status) || !link.events.includes(type)) return null;
  const at = now();
  const job = { id: newEventId(), link_id: link.id, type, data, timestamp: at, status: 'pending', attempts: 0, next_at: at };
  await outbox.put(job);
  return job;
}

/** Sends what is due. Call it every minute, and right after queueEvent. Don't run two at the same time. */
export async function flushOutbox(outbox, store, { retryMinutes = RETRY_MINUTES } = {}) {
  const out = { delivered: 0, retrying: 0, failed: 0, waiting: 0 };
  const settle = async (job, result, set) => { out[result]++; await outbox.put(Object.assign(job, set)); };
  for (const job of await outbox.due(now())) {
    const link = await store.get(job.link_id);
    if (link && link.status === 'pending') { out.waiting++; continue; }          // not approved yet: keep it
    if (!link || link.status !== 'active') { await settle(job, 'failed', { status: 'failed', last_error: link ? `Connection is ${link.status}.` : 'Connection was removed.' }); continue; }
    let error;
    try {
      const r = await sendEvent(link, job.type, job.data, job.id, job.timestamp);   // the SAME id on every retry
      if (r.status >= 200 && r.status < 300) { await settle(job, 'delivered', { status: 'delivered', attempts: job.attempts + 1, last_error: '' }); continue; }
      error = r.body.error || `HTTP ${r.status}`;
      if (r.status === 410) { await store.put(link); await settle(job, 'failed', { status: 'failed', attempts: job.attempts + 1, last_error: error }); continue; }
    } catch (e) { error = e.message; }
    const attempts = job.attempts + 1;
    if (attempts > retryMinutes.length) await settle(job, 'failed', { status: 'failed', attempts, last_error: error });
    else await settle(job, 'retrying', { attempts, last_error: error, next_at: new Date(Date.now() + retryMinutes[attempts - 1] * 60e3).toISOString() });
  }
  return out;
}

/** Tells the receiver you removed the connection (best effort). */
export async function cancel(link) {
  try { await post(link.url, { type: 'connection.cancel', version: VERSION }, link.secret); } catch (e) { /* ignore */ }
  link.status = 'cancelled';
}
