// Runs the checker against this library in both roles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as aia from '../src/aia-link.mjs';
import { memory, memoryOutbox, receiver } from './helpers.mjs';

const CHECK = fileURLToPath(new URL('../bin/aia-link-check.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function run(args) {
  const p = spawn(process.execPath, [CHECK, ...args]);
  const out = { text: '' };
  p.stdout.on('data', (c) => { out.text += c; }); p.stderr.on('data', (c) => { out.text += c; });
  out.done = new Promise((r) => p.on('close', r));
  out.until = async (re) => { for (let i = 0; i < 150; i++) { const m = out.text.match(re); if (m) return m; await sleep(100); } p.kill(); throw new Error('no ' + re + ' in:\n' + out.text); };
  return out;
}

test('checker passes this library as a receiver', async () => {
  const app = await receiver();
  const inv = await aia.createInvite(app.store, { name: 'Checker', baseUrl: app.base });
  const c = run(['receiver', inv.url, inv.code, '--events', 'order.created']);
  await c.until(/4\. Approval/);
  await aia.approve(app.store, inv.link.id);
  const code = await c.done;
  await app.close();
  assert.equal(code, 0, c.text);
});

test('checker passes this library as a sender, with a retry', async () => {
  const c = run(['sender', '--port', '5317', '--retry']);
  const url = (await c.until(/Webhook URL\s+(\S+)/))[1], code = (await c.until(/Connection code\s+(\S+)/))[1];
  const link = await aia.requestConnection({ url, code, sender: { name: 'Shop', site: 'https://shop.example.com' }, events: ['order.created'] });
  assert.equal(await aia.checkStatus(link), 'pending');
  assert.equal(await aia.checkStatus(link), 'active');
  const outbox = memoryOutbox(), links = memory(); await links.put(link);
  await aia.queueEvent(outbox, link, 'order.created', { n: 1 });
  assert.equal((await aia.flushOutbox(outbox, links, { retryMinutes: [0] })).retrying, 1);
  assert.equal((await aia.flushOutbox(outbox, links, { retryMinutes: [0] })).delivered, 1);
  await c.until(/Optional: remove/);
  await aia.cancel(link);
  assert.equal(await c.done, 0, c.text);
});
