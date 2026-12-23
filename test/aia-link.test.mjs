import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as aia from '../src/aia-link.mjs';
import { memory, memoryOutbox, receiver } from './helpers.mjs';

let app;
const quiet = console.error;
before(async () => { app = await receiver(); console.error = () => {}; });
after(async () => { console.error = quiet; await app.close(); });

const invite = () => aia.createInvite(app.store, { name: 'Shop', baseUrl: app.base });
const request = (inv, extra = {}) => aia.requestConnection({ url: inv.url, code: inv.code, sender: { name: 'Shop', site: 'https://shop.example.com/admin' }, events: ['order.created'], ...extra });
async function connected() { const inv = await invite(); const link = await request(inv); await aia.approve(app.store, inv.link.id); await aia.checkStatus(link); return { inv, link }; }
const raw = async (url, body, { secret, id = 'evt_raw', ts = Math.floor(Date.now() / 1000), headers = {} } = {}) => {
  const text = JSON.stringify(body);
  const r = await fetch(url, { method: 'POST', body: text, headers: { 'content-type': 'application/json', ...(secret ? { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': aia.sign(secret, id, ts, text) } : {}), ...headers } });
  return { status: r.status, body: await r.json() };
};

test('signature matches the published Standard Webhooks example', () => {
  assert.equal(aia.sign('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}'),
    'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});

test('request → pending → approve → event arrives', async () => {
  const inv = await invite();
  assert.ok(!JSON.stringify([...app.store.map.values()]).includes(inv.code), 'only the hash of the code is stored');
  const link = await request(inv);
  assert.equal(link.status, 'pending'); assert.equal(link.receiver_name, 'CRM');
  assert.deepEqual((await app.store.get(inv.link.id)).sender, { name: 'Shop', site: 'https://shop.example.com' });
  assert.equal(await aia.checkStatus(link), 'pending');
  await assert.rejects(aia.sendEvent(link, 'order.created', {}), /Not approved/);
  assert.equal((await raw(inv.url, { type: 'order.created' }, { secret: link.secret })).status, 409);
  assert.ok(await aia.approve(app.store, inv.link.id));
  assert.equal(await aia.approve(app.store, inv.link.id), null, 'only once');
  assert.equal(await aia.checkStatus(link), 'active');
  const r = await aia.sendEvent(link, 'order.created', { price: '₹1,499' });
  assert.deepEqual([r.status, r.body.result], [200, 'saved']);
  assert.equal(app.got.at(-1).data.price, '₹1,499');
});

test('codes: wrong, used, expired, renewed, locked', async () => {
  const inv = await invite();
  await assert.rejects(request({ ...inv, code: 'aial_wrong' }), /Wrong connection code/);
  await request(inv);
  await assert.rejects(request(inv), /already used/);

  const old = await invite();
  await app.store.put({ ...old.link, code_expires_at: new Date(Date.now() - 1000).toISOString() });
  await assert.rejects(request(old), /24 hours/);
  assert.equal((await request({ ...old, code: await aia.newCode(app.store, old.link.id) })).status, 'pending');

  const locked = await invite();
  for (let i = 0; i < 10; i++) await assert.rejects(request({ ...locked, code: 'x' }), /Wrong/);
  await assert.rejects(request(locked), /Too many wrong codes/);
});

test('events the receiver can\'t take are refused and the code stays usable', async () => {
  const inv = await invite();
  await assert.rejects(request(inv, { events: ['order.created', 'secret.stuff'] }), /Can't receive: secret.stuff/);
  assert.equal((await request(inv)).status, 'pending');
});

test('forged, old, changed, browser and unapproved messages do nothing', async () => {
  const { inv, link } = await connected();
  const n = app.got.length, event = { type: 'order.created', data: {} };
  assert.equal((await raw(inv.url, event)).status, 401);
  assert.equal((await raw(inv.url, event, { secret: aia.newSecret() })).status, 401);
  assert.equal((await raw(inv.url, event, { secret: link.secret, ts: Math.floor(Date.now() / 1000) - 600 })).status, 401);
  assert.equal((await raw(inv.url, event, { secret: link.secret, headers: { 'webhook-id': 'evt_other' } })).status, 401);
  assert.equal((await raw(inv.url, event, { secret: link.secret, headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await raw(inv.url, { type: 'order.deleted' }, { secret: link.secret })).body.ignored, true);
  assert.equal(app.got.length, n);
});

test('reject, disconnect and cancel stop the connection', async () => {
  const inv = await invite(); const rejected = await request(inv);
  await aia.reject(app.store, inv.link.id);
  assert.equal(await aia.checkStatus(rejected), 'rejected');

  const a = await connected();
  await aia.disconnect(app.store, a.inv.link.id);
  assert.equal((await aia.sendEvent(a.link, 'order.created', {})).status, 410);
  assert.equal(a.link.status, 'revoked');

  const b = await connected();
  await aia.cancel(b.link);
  assert.equal((await app.store.get(b.inv.link.id)).status, 'cancelled');
});

test('a request nobody answers expires after 7 days on both sides', async () => {
  const inv = await invite(); const link = await request(inv);
  const old = new Date(Date.now() - 8 * 86400e3).toISOString();
  await app.store.put({ ...(await app.store.get(inv.link.id)), requested_at: old });
  assert.equal(await aia.approve(app.store, inv.link.id), null);
  assert.equal(await aia.checkStatus(link), 'expired');
  assert.equal(await aia.checkStatus({ ...link, status: 'pending', requested_at: old }), 'expired');
});

test('outbox: kept while pending, retried with the same id, processed once', async () => {
  const outbox = memoryOutbox(), links = memory();
  const inv = await invite(); const link = await request(inv); await links.put(link);
  const job = await aia.queueEvent(outbox, link, 'order.created', { n: 1 });
  assert.equal(await aia.queueEvent(outbox, link, 'order.deleted', {}), null, 'not an approved event');
  assert.equal((await aia.flushOutbox(outbox, links)).waiting, 1);

  await aia.approve(app.store, inv.link.id); await aia.checkStatus(link); await links.put(link);
  app.fail = 1; app.ids = []; const n = app.got.length;
  assert.equal((await aia.flushOutbox(outbox, links, { retryMinutes: [0, 0] })).retrying, 1);
  assert.equal((await aia.flushOutbox(outbox, links, { retryMinutes: [0, 0] })).delivered, 1, 'a failed event is not mistaken for a duplicate');
  assert.deepEqual(app.ids, [job.id, job.id]);
  assert.equal(app.got.length, n + 1);
  assert.equal((await aia.sendEvent(link, 'order.created', { n: 1 }, job.id)).body.duplicate, true);
  assert.equal(app.got.length, n + 1);
});

test('outbox: gives up after the last retry, and stops when disconnected', async () => {
  const outbox = memoryOutbox(), links = memory();
  const { inv, link } = await connected(); await links.put(link);
  const a = await aia.queueEvent(outbox, link, 'order.created', {});
  app.fail = 2;
  await aia.flushOutbox(outbox, links, { retryMinutes: [0] });
  assert.equal((await aia.flushOutbox(outbox, links, { retryMinutes: [0] })).failed, 1);
  assert.equal((await outbox.get(a.id)).status, 'failed');

  await aia.disconnect(app.store, inv.link.id);
  await aia.queueEvent(outbox, link, 'order.created', {});
  assert.equal((await aia.flushOutbox(outbox, links)).failed, 1);
  assert.equal((await links.get(link.id)).status, 'revoked');
});

test('outbox: a server that is down is retried later', async () => {
  const outbox = memoryOutbox(), links = memory();
  const { link } = await connected();
  await links.put({ ...link, url: 'http://127.0.0.1:9/aia-link?id=lnk_0000000000000000' });
  const job = await aia.queueEvent(outbox, link, 'order.created', {});
  assert.equal((await aia.flushOutbox(outbox, links)).retrying, 1);
  const saved = await outbox.get(job.id);
  assert.equal(saved.status, 'pending'); assert.ok(Date.parse(saved.next_at) > Date.now() + 50e3);
});

test('plain http is refused except on this computer', async () => {
  await assert.rejects(request({ url: 'http://crm.example.com/x', code: 'x' }), /https/);
});
